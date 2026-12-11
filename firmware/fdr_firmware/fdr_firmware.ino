/*
 * ============================================================
 *  SMART DRONE BLACK BOX  -  V4 + UDP   (merged into uav-telemetry)
 * ============================================================
 *  This is code_V4 with the laptop dashboard of the uav-telemetry project plugged in.
 *  It replaces firmware/fdr_firmware/fdr_firmware.ino (the old "Part 1: sensors" sketch).
 *  Wiring, pins and I2C addresses are the same as V4.
 *
 *  What it does
 *   - Sensor task samples the IMU at 100 Hz on its own FreeRTOS task (as in V4).
 *   - SD card logging at 50 Hz, one file per boot: /flight_0001.csv ... (as in V4).
 *   - NEW: every 100 ms it sends ONE line of text over WiFi (UDP, port 5005) in the
 *     exact 18-field format of docs/packet-format.md. The Python backend on the laptop
 *     receives it and the dashboard shows it. The backend cannot tell this from the simulator.
 *       seq,t_ms,ax,ay,az,gx,gy,gz,temp_c,press_pa,hum_pct,lat,lon,alt_gps_m,speed_mps,sats,fix,vbat_v
 *
 *  What changed compared with V4 (all to follow docs/packet-format.md)
 *   - Acceleration goes out in m/s^2 (V4 used g), pressure in Pa (V4 used hPa), speed in m/s.
 *   - Axes: x = nose, y = left wing, z = up. mapAxes() is the ONE place to fix wrong signs.
 *   - Roll/pitch signs match the dashboard: roll+ = right wing down, pitch+ = nose up.
 *   - The built-in web dashboard of V4 (and /data) is gone: the laptop dashboard replaces it.
 *     /files and /download (SD card logs) still work.
 *
 *  Libraries needed (Arduino IDE > Library Manager): Adafruit BME280 (+ Adafruit Unified Sensor),
 *  SparkFun BMI270, TinyGPSPlus. Board: ESP32 Dev Module.
 *
 *  How the laptop gets the data (see README.md)
 *   - Default: the ESP32 makes its own WiFi "Drone_BlackBox". Join it from the laptop.
 *   - Or set USE_PHONE_HOTSPOT 1 below to join your phone's hotspot instead.
 * ============================================================
 */

#include <WiFi.h>
#include <WebServer.h>
#include <WiFiUdp.h>
#include <Wire.h>
#include <SPI.h>
#include <SD.h>
#include <Adafruit_BME280.h>
#include "SparkFun_BMI270_Arduino_Library.h"
#include <TinyGPSPlus.h>
#include <math.h>
#include <stdarg.h>
#include <esp_system.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/queue.h>
#include <freertos/semphr.h>
#define FW_VERSION "V5.1+UDP"

// Tiny page at http://192.168.4.1/ (the real dashboard runs on the laptop)
const char INFO_PAGE[] PROGMEM =
  "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Drone Black Box</title></head>"
  "<body style=\"font-family:Arial;background:#0b1220;color:#fff;padding:20px\">"
  "<h2>Drone Black Box " FW_VERSION "</h2>"
  "<p>Live data is sent to the laptop dashboard over UDP port 5005.</p>"
  "<p><a style=\"color:#7dd3fc\" href=\"/files\">SD card log files (JSON list)</a></p>"
  "</body></html>";

// ========== PINS / ADDRESSES ==========
// Wiring of the current build (changed from V3 on 11 Dec 2026; keep README.md "Wiring" in step with this):
//   GPS module TX -> ESP32 GPIO33 (GPS_RX is the ESP32 pin that RECEIVES). The GPS module's RX is not connected.
//   SD card: CS = GPIO27, SCK = GPIO25, MISO = GPIO26, MOSI = GPIO23.
//   BMI270 and BME280 share the I2C pins SDA = GPIO21, SCL = GPIO22.
#define SD_CS 27
#define GPS_RX 33
#define GPS_TX 17            // not wired (the NEO-7M is only listened to), but the serial port needs a pin number
#define I2C_SDA 21
#define I2C_SCL 22
#define SPI_SCK_PIN 25
#define SPI_MISO_PIN 26
#define SPI_MOSI_PIN 23
#define BME_ADDR 0x76
#define IMU_ADDR 0x69
#define I2C_CLOCK_HZ 100000   // V3 value. Can be raised to 400000 if the wiring is clean.

// ========== WIFI (UNCHANGED FROM V3) ==========
const char* wifiName = "Drone_BlackBox";
const char* wifiPassword = "Drone12345";

// ========== LIVE PACKETS TO THE LAPTOP (NEW) ==========
#define UDP_PORT 5005               // the backend listens on this port (backend/app/main.py)

// Where to send the packets.
//   ""             -> broadcast to everybody on the WiFi. Needs no setup.
//   "192.168.4.2"  -> send only to the laptop with this IP (type ipconfig in PowerShell to see it).
// Some phone hotspots block broadcasts between devices. If no data arrives, set the laptop IP.
const char* LAPTOP_IP = "";

// 0 = the ESP32 makes its own WiFi (name/password above). The laptop joins it. (flight days)
// 1 = the ESP32 joins your phone hotspot (2.4 GHz). The laptop must be on the same hotspot. (development)
#define USE_PHONE_HOTSPOT 0
#if __has_include("secrets.h")
  #include "secrets.h"              // optional, git-ignored: #define HOTSPOT_SSID "..."  #define HOTSPOT_PASS "..."
#endif
#ifndef HOTSPOT_SSID
  #define HOTSPOT_SSID "YOUR_PHONE_HOTSPOT"
#endif
#ifndef HOTSPOT_PASS
  #define HOTSPOT_PASS "YOUR_HOTSPOT_PASSWORD"
#endif

// ========== OPTIONAL HARDWARE ==========
// Battery voltage: needs the divider from the power design
// (battery+ -> R1 100k -> GPIO34 -> R2 100k -> GND, 100 nF across R2).
// Leave at 0 until that is wired, or the floating pin will read nonsense.
#define USE_BATTERY_SENSE 0
#define BATT_PIN 34
#define BATT_DIVIDER_RATIO 2.0f     // (R1+R2)/R2
#define BATT_CAL_FACTOR 1.0f        // trim to match a multimeter
#define BATT_CELLS 1
#define BATT_LOW_PER_CELL 3.5f      // volts per cell -> LOW BATTERY warning
// While USE_BATTERY_SENSE is 0 there is no real battery reading, but every packet needs a vbat_v
// (the backend rejects packets without one). This FIXED number is sent instead. It is NOT a measurement.
// Pick a value above the 3.5 V warning limit, or the dashboard will show a battery alert.
#define BATT_PLACEHOLDER_V 4.00f

// Set to 1 only after checking your BMI270 library's header for the exact
// setter names. Default (0) leaves the library's own rate/range settings.
#define CONFIGURE_IMU_RATE 0

// ========== SD CARD ==========
// 1 = log to the SD card (insert a FAT32 card BEFORE power-up).
// 0 = run with no SD card at all (bench testing): no SD access, no retries, no warnings about it.
#define USE_SD 1
// If the card stops working while running, try to bring it back this often. Each try can freeze
// the main loop (and so the live UDP packets) for about a second, so keep this long.
const uint32_t SD_RETRY_MS = 30000;

// ========== TIMING ==========
const uint32_t IMU_PERIOD_MS = 10;      // 100 Hz sensor task
const uint32_t BARO_PERIOD_MS = 50;     // 20 Hz
const uint32_t HUM_PERIOD_MS = 1000;    // humidity changes slowly
const uint32_t BATT_PERIOD_MS = 200;
const uint32_t LOG_PERIOD_MS = 20;      // 50 Hz CSV rows
const uint32_t SD_FLUSH_MS = 500;       // worst-case data loss on power cut
const uint32_t SERIAL_PERIOD_MS = 2000;
const uint32_t UDP_PERIOD_MS = 100;     // 10 Hz packets to the laptop (docs/packet-format.md)
const uint32_t LATCH_MS = 5000;         // keep event warnings visible this long

// ========== WARNING THRESHOLDS (V3 values) ==========
const float TEMP_WARN_C = 60.0f;
const float ALT_WARN_M = 152.4f;        // 500 ft
const float TILT_WARN_DEG = 30.0f;
const float HIGH_G_WARN = 3.0f;
const float ROT_WARN_DPS = 200.0f;
const float SPEED_WARN_KMH = 50.0f;
const float FREEFALL_G = 0.3f;
const int FREEFALL_SAMPLES = 5;         // 5 x 10 ms

// ========== FILTER / CALIBRATION ==========
const float COMP_ALPHA = 0.98f;
const float ACCEL_TRUST_BAND = 0.25f;   // ignore accel tilt when |G-1| is larger (maneuvering)
const int CAL_ATTEMPTS = 3;
const double CAL_MAX_GYRO_STD = 2.0;    // deg/s
const double CAL_MAX_G_ERROR = 0.15;

// Stationary detection (used to allow log downloads only on the ground)
const float STILL_ROT_DPS = 15.0f;
const float STILL_G_BAND = 0.15f;
const uint32_t DOWNLOAD_STILL_MS = 3000;

// ========== WARNING FLAGS ==========
enum : uint32_t {
  W_BME = 1UL << 0,
  W_IMU = 1UL << 1,
  W_NOCAL = 1UL << 2,
  W_TEMP = 1UL << 3,
  W_ALT = 1UL << 4,
  W_TILT = 1UL << 5,
  W_HIGHG = 1UL << 6,
  W_ROT = 1UL << 7,
  W_FREEFALL = 1UL << 8,
  W_BATT = 1UL << 9,
  W_SPEED = 1UL << 10,
  W_NOFIX = 1UL << 11,
  W_SD = 1UL << 12,
  W_DROP = 1UL << 13
};

const uint32_t W_LATCH_MASK = W_TILT | W_HIGHG | W_ROT | W_FREEFALL;

struct FlagName {
  uint32_t bit;
  const char* text;
};

const FlagName FLAG_NAMES[] = {
  { W_BME, "BME280 UNAVAILABLE" },
  { W_IMU, "BMI270 UNAVAILABLE" },
  { W_NOCAL, "IMU NOT CALIBRATED" },
  { W_TEMP, "HIGH TEMPERATURE" },
  { W_ALT, "ALTITUDE ABOVE 500 FT" },
  { W_TILT, "EXCESSIVE TILT" },
  { W_HIGHG, "HIGH ACCELERATION" },
  { W_ROT, "RAPID ROTATION" },
  { W_FREEFALL, "POSSIBLE FREEFALL" },
  { W_BATT, "LOW BATTERY" },
  { W_SPEED, "HIGH GPS SPEED" },
  { W_NOFIX, "GPS NO FIX" },
  { W_SD, "SD LOGGING UNAVAILABLE" },
  { W_DROP, "LOG BUFFER OVERRUN" }
};
const int FLAG_COUNT = sizeof(FLAG_NAMES) / sizeof(FLAG_NAMES[0]);

// ========== DATA TYPES ==========
// Latest values, written by the sensor task, read by loop() (guarded by telMutex).
// Units here: acceleration in g, pressure in hPa, rotation in deg/s, all in DRONE axes (see mapAxes).
// The packet builder converts to the units of docs/packet-format.md.
struct Telemetry {
  uint32_t packetId = 0;
  uint32_t tMs = 0;
  float temperature = NAN, pressure = NAN, humidity = NAN;
  float relAlt = NAN, vSpeed = NAN;
  float ax = NAN, ay = NAN, az = NAN;
  float gx = NAN, gy = NAN, gz = NAN;
  float totalG = NAN, roll = NAN, pitch = NAN, rotRate = NAN;
  float maxG = NAN, maxRot = NAN, maxAlt = NAN;
  float battV = NAN;
  uint32_t flags = 0;        // active right now
  uint32_t flagsShown = 0;   // active + latched
  uint32_t stillMs = 0;      // how long the IMU has been quiet
};

// One CSV row, passed from the sensor task to the SD writer through a queue
struct LogRecord {
  uint32_t packetId;
  uint32_t tMs;
  float temperature, pressure, humidity, relAlt, vSpeed;
  float ax, ay, az, gx, gy, gz;
  float totalG, peakG, roll, pitch, rotRate, peakRot;
  float battV;
  uint32_t flags;
};

// ========== GLOBALS ==========
WebServer server(80);
Adafruit_BME280 bme;
BMI270 imu;
TinyGPSPlus gps;
HardwareSerial gpsSerial(2);

volatile bool bmeOK = false;
volatile bool imuOK = false;
volatile bool calibrated = false;
bool baselineSet = false;
bool sdOK = false;
bool loggingOK = false;
bool logActive = false;

float startingAltitude = 0;
float gyroOffsetX = 0, gyroOffsetY = 0, gyroOffsetZ = 0;
float rollOffset = 0, pitchOffset = 0;

SemaphoreHandle_t telMutex;
QueueHandle_t logQueue;
Telemetry shared;               // sensor task writes, loop() reads via getSnapshot()
Telemetry snap;                 // loop()'s private copy
volatile uint32_t droppedRecords = 0;   // queue was full
uint32_t rowsLost = 0;                  // SD unavailable / write failed
uint32_t lastDropCount = 0;
uint32_t lastDropMs = 0;

File logFile;
char logPath[24] = "";
uint32_t lastFlush = 0;
uint32_t lastForcedFlush = 0;
uint32_t lastSdRetry = 0;
uint32_t lastSerial = 0;

const char CSV_HEADER[] =
  "packet_id,uptime_ms,utc,battery_v,temperature_C,pressure_hPa,"
  "humidity_pct,relative_altitude_m,vertical_speed_mps,"
  "ax_g,ay_g,az_g,gx_dps,gy_dps,gz_dps,total_g,peak_g,"
  "roll_deg,pitch_deg,rotation_dps,peak_rotation_dps,"
  "latitude,longitude,speed_kmph,heading_deg,gps_altitude_m,"
  "satellites,gps_fix,flags,warnings";

// ========== SMALL HELPERS ==========
float wrap180(float a) {
  while (a > 180.0f) a -= 360.0f;
  while (a < -180.0f) a += 360.0f;
  return a;
}

// ===== The ONE place where chip axes become drone axes =====
// Input: a vector as the BMI270 reports it (cx, cy, cz). Output: the same vector in drone axes:
//   x = nose, y = left wing, z = up.   (docs/packet-format.md, "Axes and angles")
// Used for BOTH the accelerometer and the gyro. Fix wrong signs HERE after the hand-tilt tests:
//   level -> az = +9.81 | nose up -> ax positive | right wing down -> ay positive.
// Change TWO axes together (a rotation); flipping only one makes a mirror image and the gyro tests fail.
void mapAxes(float cx, float cy, float cz, float &x, float &y, float &z) {
  x = cx;    // drone x (nose)
  y = cy;    // drone y (left wing)
  z = cz;    // drone z (up)
}

float pressureToAltitude(float hPa) {
  return 44330.0f * (1.0f - powf(hPa / 1013.25f, 0.1903f));
}

bool gpsFixAvailable() {
  return gps.location.isValid() && gps.location.age() < 5000;
}

bool gpsSpeedAvailable() {
  return gpsFixAvailable() && gps.speed.isValid() && gps.speed.age() < 5000;
}

bool gpsAltitudeAvailable() {
  return gpsFixAvailable() && gps.altitude.isValid() && gps.altitude.age() < 5000;
}

bool formatUtc(char* out, size_t n) {
  if (gps.date.isValid() && gps.time.isValid() && gps.time.age() < 5000) {
    snprintf(out, n, "%04d-%02d-%02dT%02d:%02d:%02dZ",
             (int)gps.date.year(), (int)gps.date.month(), (int)gps.date.day(),
             (int)gps.time.hour(), (int)gps.time.minute(), (int)gps.time.second());
    return true;
  }
  out[0] = 0;
  return false;
}

const char* resetReasonStr(esp_reset_reason_t r) {
  switch (r) {
    case ESP_RST_POWERON: return "POWER_ON";
    case ESP_RST_EXT: return "EXTERNAL_PIN";
    case ESP_RST_SW: return "SOFTWARE";
    case ESP_RST_PANIC: return "PANIC_CRASH";
    case ESP_RST_INT_WDT: return "INTERRUPT_WATCHDOG";
    case ESP_RST_TASK_WDT: return "TASK_WATCHDOG";
    case ESP_RST_WDT: return "OTHER_WATCHDOG";
    case ESP_RST_DEEPSLEEP: return "DEEP_SLEEP";
    case ESP_RST_BROWNOUT: return "BROWNOUT";
    case ESP_RST_SDIO: return "SDIO";
    default: return "UNKNOWN";
  }
}

void buildWarnings(uint32_t flags, char* out, size_t cap) {
  size_t n = 0;
  out[0] = 0;
  for (int i = 0; i < FLAG_COUNT; i++) {
    if (flags & FLAG_NAMES[i].bit) {
      int w = snprintf(out + n, cap - n, "%s%s", n ? " | " : "", FLAG_NAMES[i].text);
      if (w < 0 || (size_t)w >= cap - n) break;
      n += (size_t)w;
    }
  }
  if (n == 0) snprintf(out, cap, "NONE");
}

uint32_t loopFlags() {
  uint32_t f = 0;
  if (gpsSpeedAvailable() && gps.speed.kmph() > SPEED_WARN_KMH) f |= W_SPEED;
  if (!gpsFixAvailable()) f |= W_NOFIX;
#if USE_SD
  if (!sdOK || !loggingOK) f |= W_SD;
#endif
  if (lastDropMs != 0 && millis() - lastDropMs < 5000) f |= W_DROP;
  return f;
}

bool getSnapshot() {
  if (xSemaphoreTake(telMutex, pdMS_TO_TICKS(5)) == pdTRUE) {
    snap = shared;
    xSemaphoreGive(telMutex);
    return true;
  }
  return false;   // keep the previous copy
}

// ========== BATTERY ==========
#if USE_BATTERY_SENSE
float readBatteryV() {
  uint32_t mv = 0;
  for (int i = 0; i < 16; i++) mv += analogReadMilliVolts(BATT_PIN);
  return (mv / 16.0f) / 1000.0f * BATT_DIVIDER_RATIO * BATT_CAL_FACTOR;
}
#endif

// ========== SENSOR SETUP / CALIBRATION ==========
void resetI2CBus() {
  Wire.end();
  Wire.begin(I2C_SDA, I2C_SCL);
  Wire.setClock(I2C_CLOCK_HZ);
}

void configureBME() {
  bme.setSampling(Adafruit_BME280::MODE_NORMAL,
                  Adafruit_BME280::SAMPLING_X2,    // temperature
                  Adafruit_BME280::SAMPLING_X4,    // pressure
                  Adafruit_BME280::SAMPLING_X1,    // humidity
                  Adafruit_BME280::FILTER_X4,
                  Adafruit_BME280::STANDBY_MS_0_5);
}

// Average 30 pressure readings so the "0 m" reference isn't one noisy sample
bool captureBaseline() {
  float sum = 0;
  int n = 0;
  for (int i = 0; i < 30; i++) {
    float p = bme.readPressure() / 100.0f;
    if (!isnan(p) && p > 300.0f && p < 1100.0f) {
      sum += pressureToAltitude(p);
      n++;
    }
    delay(20);
  }
  if (n >= 10) {
    startingAltitude = sum / n;
    baselineSet = true;
    return true;
  }
  return false;
}

void calibrateBMI270() {
  if (!imuOK) return;

  for (int attempt = 1; attempt <= CAL_ATTEMPTS; attempt++) {
    Serial.printf("Keep BMI270 stationary and level for calibration (attempt %d/%d)...\n",
                  attempt, CAL_ATTEMPTS);

    double sGX = 0, sGY = 0, sGZ = 0, sGX2 = 0, sGY2 = 0, sGZ2 = 0;
    double sRoll = 0, sPitch = 0, sG = 0;
    int valid = 0;

    for (int i = 0; i < 200; i++) {
      while (gpsSerial.available()) gps.encode(gpsSerial.read());   // keep reading GPS

      if (imu.getSensorData() == BMI2_OK) {
        float x, y, z;   // acceleration in DRONE axes, so the "level" offsets match the filter in sensorTask
        mapAxes(imu.data.accelX, imu.data.accelY, imu.data.accelZ, x, y, z);
        float gx = imu.data.gyroX;   // gyro bias is kept in the CHIP's own axes (it is mapped after subtracting)
        float gy = imu.data.gyroY;
        float gz = imu.data.gyroZ;

        sGX += gx;  sGX2 += (double)gx * gx;
        sGY += gy;  sGY2 += (double)gy * gy;
        sGZ += gz;  sGZ2 += (double)gz * gz;
        sRoll += atan2(y, z) * 180.0 / PI;
        sPitch += atan2(x, sqrt((double)y * y + (double)z * z)) * 180.0 / PI;   // nose up = positive
        sG += sqrt((double)x * x + (double)y * y + (double)z * z);
        valid++;
      }
      delay(10);
    }

    if (valid < 150) {
      Serial.println("Calibration: too few valid samples.");
      continue;
    }

    double mGX = sGX / valid, mGY = sGY / valid, mGZ = sGZ / valid;
    double sdX = sqrt(fmax(0.0, sGX2 / valid - mGX * mGX));
    double sdY = sqrt(fmax(0.0, sGY2 / valid - mGY * mGY));
    double sdZ = sqrt(fmax(0.0, sGZ2 / valid - mGZ * mGZ));
    double mG = sG / valid;

    if (sdX > CAL_MAX_GYRO_STD || sdY > CAL_MAX_GYRO_STD || sdZ > CAL_MAX_GYRO_STD ||
        fabs(mG - 1.0) > CAL_MAX_G_ERROR) {
      Serial.println("Calibration rejected: board was moving or accel reading is off.");
      delay(500);
      continue;
    }

    gyroOffsetX = (float)mGX;
    gyroOffsetY = (float)mGY;
    gyroOffsetZ = (float)mGZ;
    rollOffset = (float)(sRoll / valid);     // "level" = how the board sat at boot
    pitchOffset = (float)(sPitch / valid);
    calibrated = true;
    Serial.println("BMI270 calibration completed!");
    return;
  }

  Serial.println("WARNING: BMI270 calibration failed - using uncalibrated values!");
}

// ========== SENSOR TASK (100 Hz, own FreeRTOS task) ==========
void sensorTask(void* arg) {
  (void)arg;

  // Local state (this task is the only user of these)
  float roll = NAN, pitch = NAN;
  bool filterInit = false;
  float temperature = NAN, pressure = NAN, humidity = NAN;
  float relAlt = NAN, vSpeed = NAN, prevAlt = NAN;
  float ax = NAN, ay = NAN, az = NAN, gx = NAN, gy = NAN, gz = NAN;
  float totalG = NAN, rotRate = NAN;
  float battV = NAN;
  float peakG = NAN, peakRot = NAN;
  float maxG = NAN, maxRot = NAN, maxAlt = NAN;
  uint32_t evSinceLog = 0;
  uint32_t packetCounter = 0;
  uint32_t lastBaro = 0, lastHum = 0, lastBatt = 0, lastLog = 0, lastMotion = 0;
  uint32_t lastImuRetry = 0, lastBmeRetry = 0;
  (void)lastBatt;   // only used when USE_BATTERY_SENSE is 1
  uint32_t lastSeen[16];
  for (int i = 0; i < 16; i++) lastSeen[i] = 0;
  int imuFails = 0, bmeFails = 0, freefallCount = 0;
  uint32_t lastUs = micros();
  Telemetry local;

#if USE_BATTERY_SENSE
  analogSetPinAttenuation(BATT_PIN, ADC_11db);
#endif

  TickType_t wake = xTaskGetTickCount();

  for (;;) {
    vTaskDelayUntil(&wake, pdMS_TO_TICKS(IMU_PERIOD_MS));
    uint32_t nowMs = millis();
    uint32_t us = micros();
    float dt = (us - lastUs) / 1000000.0f;
    lastUs = us;
    if (dt <= 0.0f || dt > 0.1f) dt = IMU_PERIOD_MS / 1000.0f;

    // ---------- IMU ----------
    if (imuOK) {
      if (imu.getSensorData() == BMI2_OK) {
        imuFails = 0;
        float x, y, z;   // drone axes
        mapAxes(imu.data.accelX, imu.data.accelY, imu.data.accelZ, x, y, z);
        ax = x; ay = y; az = z;
        mapAxes(imu.data.gyroX - gyroOffsetX,
                imu.data.gyroY - gyroOffsetY,
                imu.data.gyroZ - gyroOffsetZ, gx, gy, gz);
        totalG = sqrtf(x * x + y * y + z * z);
        rotRate = sqrtf(gx * gx + gy * gy + gz * gz);

        float accRoll = atan2f(y, z) * RAD_TO_DEG - rollOffset;
        float accPitch = atan2f(x, sqrtf(y * y + z * z)) * RAD_TO_DEG - pitchOffset;   // nose up = positive

        if (!filterInit) {
          roll = accRoll;
          pitch = accPitch;
          filterInit = true;
        } else {
          // Gyro for fast changes, accel to stop drift. While maneuvering
          // (|G-1| large) the accel tilt is untrustworthy, so use gyro only.
          float a = (fabsf(totalG - 1.0f) > ACCEL_TRUST_BAND) ? 1.0f : COMP_ALPHA;
          float rp = roll + gx * dt;
          roll = wrap180(rp + (1.0f - a) * wrap180(accRoll - rp));
          float pp = pitch - gy * dt;   // gy+ = nose DOWN (docs/packet-format.md), so subtract
          pitch = wrap180(pp + (1.0f - a) * wrap180(accPitch - pp));
        }

        if (isnan(peakG) || totalG > peakG) peakG = totalG;
        if (isnan(maxG) || totalG > maxG) maxG = totalG;
        if (isnan(peakRot) || rotRate > peakRot) peakRot = rotRate;
        if (isnan(maxRot) || rotRate > maxRot) maxRot = rotRate;
      } else {
        ax = ay = az = NAN;
        gx = gy = gz = NAN;
        totalG = rotRate = roll = pitch = NAN;
        filterInit = false;
        if (++imuFails >= 25) imuOK = false;   // ~250 ms of failures -> try to recover
      }
    } else if (nowMs - lastImuRetry >= 2000) {
      lastImuRetry = nowMs;
      resetI2CBus();
      imuOK = (imu.beginI2C(IMU_ADDR, Wire) == BMI2_OK);
      imuFails = 0;
      filterInit = false;
    }

    // Quiet-time tracker (downloads are only allowed when still)
    if (isnan(rotRate) || rotRate > STILL_ROT_DPS || fabsf(totalG - 1.0f) > STILL_G_BAND) {
      lastMotion = nowMs;
    }

    // ---------- BME280 ----------
    if (bmeOK) {
      if (nowMs - lastBaro >= BARO_PERIOD_MS) {
        float dtb = (nowMs - lastBaro) / 1000.0f;
        lastBaro = nowMs;
        float t = bme.readTemperature();
        float p = bme.readPressure() / 100.0f;
        if (!isnan(t) && !isnan(p) && p > 300.0f && p < 1100.0f) {
          bmeFails = 0;
          temperature = t;
          pressure = p;
          float alt = pressureToAltitude(p) - startingAltitude;
          if (!isnan(prevAlt) && dtb > 0.0f) {
            float vs = (alt - prevAlt) / dtb;
            vSpeed = isnan(vSpeed) ? 0.0f : 0.85f * vSpeed + 0.15f * vs;
          }
          prevAlt = alt;
          relAlt = alt;
          if (isnan(maxAlt) || alt > maxAlt) maxAlt = alt;
        } else if (++bmeFails >= 10) {
          bmeOK = false;
          temperature = pressure = humidity = relAlt = vSpeed = prevAlt = NAN;
        }
      }
      if (bmeOK && nowMs - lastHum >= HUM_PERIOD_MS) {
        lastHum = nowMs;
        humidity = bme.readHumidity();
      }
    } else if (nowMs - lastBmeRetry >= 2000) {
      lastBmeRetry = nowMs;
      resetI2CBus();
      if (bme.begin(BME_ADDR)) {
        configureBME();
        bmeOK = true;
        bmeFails = 0;
        if (!baselineSet) captureBaseline();
      }
    }

    // ---------- Battery ----------
#if USE_BATTERY_SENSE
    if (nowMs - lastBatt >= BATT_PERIOD_MS) {
      lastBatt = nowMs;
      float v = readBatteryV();
      battV = isnan(battV) ? v : 0.8f * battV + 0.2f * v;
    }
#endif

    // ---------- Warnings ----------
    if (!isnan(totalG) && totalG < FREEFALL_G) {
      if (freefallCount < 1000) freefallCount++;
    } else {
      freefallCount = 0;
    }

    uint32_t f = 0;
    if (!bmeOK || isnan(temperature)) f |= W_BME;
    if (!imuOK || isnan(totalG)) f |= W_IMU;
    if (!calibrated) f |= W_NOCAL;
    if (!isnan(temperature) && temperature > TEMP_WARN_C) f |= W_TEMP;
    if (!isnan(relAlt) && relAlt > ALT_WARN_M) f |= W_ALT;
    if ((!isnan(roll) && fabsf(roll) > TILT_WARN_DEG) ||
        (!isnan(pitch) && fabsf(pitch) > TILT_WARN_DEG)) f |= W_TILT;
    if (!isnan(totalG) && totalG > HIGH_G_WARN) f |= W_HIGHG;
    if (!isnan(rotRate) && rotRate > ROT_WARN_DPS) f |= W_ROT;
    if (freefallCount >= FREEFALL_SAMPLES) f |= W_FREEFALL;
#if USE_BATTERY_SENSE
    if (!isnan(battV) && battV < BATT_LOW_PER_CELL * BATT_CELLS) f |= W_BATT;
#endif

    // Latch short events so a 20 ms spike is still visible on the dashboard
    uint32_t shown = f;
    for (int i = 0; i < 16; i++) {
      uint32_t bit = 1UL << i;
      if (!(W_LATCH_MASK & bit)) continue;
      if (f & bit) {
        lastSeen[i] = nowMs;
      } else if (lastSeen[i] != 0 && nowMs - lastSeen[i] < LATCH_MS) {
        shown |= bit;
      }
    }
    evSinceLog |= f;

    // ---------- Publish latest values for the dashboard ----------
    local.tMs = nowMs;
    local.temperature = temperature;
    local.pressure = pressure;
    local.humidity = humidity;
    local.relAlt = relAlt;
    local.vSpeed = vSpeed;
    local.ax = ax; local.ay = ay; local.az = az;
    local.gx = gx; local.gy = gy; local.gz = gz;
    local.totalG = totalG;
    local.roll = roll;
    local.pitch = pitch;
    local.rotRate = rotRate;
    local.maxG = maxG;
    local.maxRot = maxRot;
    local.maxAlt = maxAlt;
    local.battV = battV;
    local.flags = f;
    local.flagsShown = shown;
    local.stillMs = nowMs - lastMotion;
    local.packetId = packetCounter;
    if (xSemaphoreTake(telMutex, pdMS_TO_TICKS(2)) == pdTRUE) {
      shared = local;
      xSemaphoreGive(telMutex);
    }

    // ---------- Queue a CSV row ----------
    if (nowMs - lastLog >= LOG_PERIOD_MS) {
      lastLog = nowMs;
      LogRecord r;
      r.packetId = ++packetCounter;   // gaps in packet_id = rows that were dropped
      r.tMs = nowMs;
      r.temperature = temperature;
      r.pressure = pressure;
      r.humidity = humidity;
      r.relAlt = relAlt;
      r.vSpeed = vSpeed;
      r.ax = ax; r.ay = ay; r.az = az;
      r.gx = gx; r.gy = gy; r.gz = gz;
      r.totalG = totalG;
      r.peakG = peakG;
      r.roll = roll;
      r.pitch = pitch;
      r.rotRate = rotRate;
      r.peakRot = peakRot;
      r.battV = battV;
      r.flags = evSinceLog;
      if (xQueueSend(logQueue, &r, 0) != pdTRUE) {
        droppedRecords = droppedRecords + 1;
      }
      peakG = NAN;
      peakRot = NAN;
      evSinceLog = 0;
    }
  }
}

// ========== MICROSD LOGGING ==========
void rowPrintf(char* b, size_t cap, size_t& n, const char* fmt, ...) {
  if (n >= cap - 1) return;
  va_list ap;
  va_start(ap, fmt);
  int w = vsnprintf(b + n, cap - n, fmt, ap);
  va_end(ap);
  if (w > 0) {
    n += (size_t)w;
    if (n > cap - 1) n = cap - 1;
  }
}

void rowFloat(char* b, size_t cap, size_t& n, float v, int dec) {
  if (isnan(v) || isinf(v)) {
    rowPrintf(b, cap, n, ",");
  } else {
    rowPrintf(b, cap, n, "%.*f,", dec, v);
  }
}

bool writeRow(const LogRecord& r) {
  char row[760];
  size_t n = 0;
  const size_t cap = sizeof(row);
  char utc[24];

  rowPrintf(row, cap, n, "%lu,%lu,", (unsigned long)r.packetId, (unsigned long)r.tMs);
  if (formatUtc(utc, sizeof(utc))) {
    rowPrintf(row, cap, n, "%s,", utc);
  } else {
    rowPrintf(row, cap, n, ",");
  }

  rowFloat(row, cap, n, r.battV, 2);
  rowFloat(row, cap, n, r.temperature, 2);
  rowFloat(row, cap, n, r.pressure, 2);
  rowFloat(row, cap, n, r.humidity, 2);
  rowFloat(row, cap, n, r.relAlt, 2);
  rowFloat(row, cap, n, r.vSpeed, 2);
  rowFloat(row, cap, n, r.ax, 3);
  rowFloat(row, cap, n, r.ay, 3);
  rowFloat(row, cap, n, r.az, 3);
  rowFloat(row, cap, n, r.gx, 2);
  rowFloat(row, cap, n, r.gy, 2);
  rowFloat(row, cap, n, r.gz, 2);
  rowFloat(row, cap, n, r.totalG, 3);
  rowFloat(row, cap, n, r.peakG, 3);
  rowFloat(row, cap, n, r.roll, 2);
  rowFloat(row, cap, n, r.pitch, 2);
  rowFloat(row, cap, n, r.rotRate, 2);
  rowFloat(row, cap, n, r.peakRot, 2);

  // GPS values are the latest known at write time (GPS updates ~1 Hz)
  bool fix = gpsFixAvailable();
  if (fix) {
    rowPrintf(row, cap, n, "%.6f,%.6f,", gps.location.lat(), gps.location.lng());
  } else {
    rowPrintf(row, cap, n, ",,");
  }
  if (gpsSpeedAvailable()) rowPrintf(row, cap, n, "%.2f,", gps.speed.kmph());
  else rowPrintf(row, cap, n, ",");
  if (gps.course.isValid() && gps.course.age() < 5000) rowPrintf(row, cap, n, "%.1f,", gps.course.deg());
  else rowPrintf(row, cap, n, ",");
  if (gpsAltitudeAvailable()) rowPrintf(row, cap, n, "%.2f,", gps.altitude.meters());
  else rowPrintf(row, cap, n, ",");
  if (gps.satellites.isValid() && gps.satellites.age() < 5000) {
    rowPrintf(row, cap, n, "%u,", (unsigned)gps.satellites.value());
  } else {
    rowPrintf(row, cap, n, ",");
  }
  rowPrintf(row, cap, n, "%s,", fix ? "YES" : "NO");

  uint32_t fl = r.flags | loopFlags();
  char warn[300];
  buildWarnings(fl, warn, sizeof(warn));
  rowPrintf(row, cap, n, "%lu,%s\n", (unsigned long)fl, warn);

  size_t written = logFile.write((const uint8_t*)row, n);
  return written == n;
}

bool openNewLogFile() {
  for (int i = 1; i < 10000; i++) {
    snprintf(logPath, sizeof(logPath), "/flight_%04d.csv", i);
    if (!SD.exists(logPath)) break;
  }

  logFile = SD.open(logPath, FILE_WRITE);
  if (!logFile) {
    Serial.println("ERROR: Cannot create log file!");
    return false;
  }

  logFile.println(CSV_HEADER);
  logFile.flush();
  if (logFile.getWriteError()) {
    Serial.println("ERROR: CSV header write failed!");
    logFile.close();
    return false;
  }

  // Remember how this session started (a BROWNOUT here means a power problem)
  File sf = SD.open("/sessions.txt", FILE_APPEND);
  if (sf) {
    sf.printf("%s fw=%s reset=%s\n", logPath + 1, FW_VERSION, resetReasonStr(esp_reset_reason()));
    sf.close();
  }

  Serial.print("Logging to ");
  Serial.println(logPath);
  return true;
}

void sdFailed() {
  if (logFile) logFile.close();
  logActive = false;
  loggingOK = false;
  Serial.println("ERROR: SD write failed - will retry.");
}

void tryRecoverSD() {
  SD.end();
  sdOK = SD.begin(SD_CS, SPI);
  if (!sdOK) return;

  if (logPath[0] == 0) {
    logActive = openNewLogFile();
  } else {
    logFile = SD.open(logPath, FILE_APPEND);
    logActive = (bool)logFile;
  }
  loggingOK = logActive;
  if (logActive) Serial.println("SD recovered, logging resumed.");
}

void serviceLogging() {
  LogRecord r;
  uint32_t now = millis();

  if (droppedRecords != lastDropCount) {
    lastDropCount = droppedRecords;
    lastDropMs = now;
  }

  if (!logActive) {
    // Empty the queue so it never stays full
#if USE_SD
    while (xQueueReceive(logQueue, &r, 0) == pdTRUE) rowsLost++;
    // Retry only if the card worked earlier in this run (logPath is set once a file was opened).
    // A card that was never found at power-up is NOT retried: SD.begin() with no card freezes
    // the loop for about a second, which showed up as a gap in the live packets every 5 s.
    if (logPath[0] != 0 && now - lastSdRetry >= SD_RETRY_MS) {
      lastSdRetry = now;
      tryRecoverSD();
    }
#else
    while (xQueueReceive(logQueue, &r, 0) == pdTRUE) {}
#endif
    return;
  }

  int count = 0;
  bool impact = false;
  while (count < 40 && xQueueReceive(logQueue, &r, 0) == pdTRUE) {
    if (!writeRow(r)) {
      rowsLost++;
      sdFailed();
      return;
    }
    if (r.flags & W_HIGHG) impact = true;
    count++;
  }

  now = millis();
  bool due = (now - lastFlush >= SD_FLUSH_MS);
  bool urgent = impact && (now - lastForcedFlush >= 100);
  if (due || urgent) {
    logFile.flush();
    lastFlush = now;
    if (urgent) lastForcedFlush = now;
    if (logFile.getWriteError()) {
      sdFailed();
      return;
    }
  }
  loggingOK = true;
}

// ========== WEB HANDLERS ==========
void addCors() {
  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.sendHeader("Cache-Control", "no-store");
}

void handleRoot() {
  addCors();
  server.send_P(200, "text/html", INFO_PAGE);
}

// Downloads block the main loop, so only allow them when stationary on the ground
bool downloadAllowed() {
  getSnapshot();
  bool still = snap.stillMs >= DOWNLOAD_STILL_MS;
  bool low = isnan(snap.relAlt) || fabsf(snap.relAlt) < 2.0f;
  bool slow = !gpsSpeedAvailable() || gps.speed.kmph() < 3.0;
  return still && low && slow;
}

bool validLogName(const String& name) {
  return name.startsWith("flight_") && name.endsWith(".csv") &&
         name.indexOf('/') < 0 && name.indexOf("..") < 0;
}

void handleFiles() {
  addCors();
  if (!sdOK) {
    server.send(503, "application/json", "[]");
    return;
  }
  String out = "[";
  bool first = true;
  File root = SD.open("/");
  if (root) {
    File f = root.openNextFile();
    while (f) {
      String n = f.name();
      if (n.startsWith("/")) n = n.substring(1);
      if (!f.isDirectory() && validLogName(n)) {
        if (!first) out += ",";
        first = false;
        out += "{\"name\":\"" + n + "\",\"size\":" + String((unsigned long)f.size()) + "}";
      }
      f.close();
      f = root.openNextFile();
    }
    root.close();
  }
  out += "]";
  server.send(200, "application/json", out);
}

void handleDownload() {
  addCors();
  if (!sdOK) {
    server.send(503, "text/plain", "SD card not available");
    return;
  }
  String name = server.arg("name");
  if (name.length() == 0 && logPath[0] != 0) name = String(logPath + 1);
  if (!validLogName(name)) {
    server.send(400, "text/plain", "Bad file name");
    return;
  }
  if (!downloadAllowed()) {
    server.send(409, "text/plain",
                "Vehicle is moving or airborne - download blocked to protect logging.");
    return;
  }
  if (logActive && logFile) logFile.flush();

  File f = SD.open("/" + name, FILE_READ);
  if (!f) {
    server.send(404, "text/plain", "File not found");
    return;
  }
  server.sendHeader("Content-Disposition", "attachment; filename=\"" + name + "\"");
  server.streamFile(f, "text/csv");
  f.close();
}

void handleNotFound() {
  if (server.method() == HTTP_OPTIONS) {
    server.sendHeader("Access-Control-Allow-Origin", "*");
    server.sendHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    server.sendHeader("Access-Control-Allow-Headers", "*");
    server.send(204);
  } else {
    server.send(404, "text/plain", "Not found");
  }
}

// ========== LIVE PACKETS TO THE LAPTOP (UDP) ==========

// ---- BEGIN PACKET BUILDER (self-contained: also compiled on a PC to test it against the backend) ----
static const float G_MS2 = 9.81f;   // 1 g in m/s^2

// Makes ONE line of docs/packet-format.md (18 numbers, ends with a newline).
// Returns the length of the line, or 0 if any value is not usable. In that case *why names the
// bad value. We never send nan, inf, empty fields or made-up numbers: the packet is skipped instead
// (the caller still counts it in seq, so the laptop sees it as a lost packet).
size_t buildPacket(char* out, size_t cap, uint32_t seq, uint32_t tMs, const Telemetry& s,
                   double lat, double lon, float altGps, float speedMps,
                   int sats, int fix, float vbat, const char** why) {
  struct Check { const char* name; float v; float lo; float hi; };
  const float ax = s.ax * G_MS2, ay = s.ay * G_MS2, az = s.az * G_MS2;
  const float pressPa = s.pressure * 100.0f;     // Telemetry keeps hPa, the packet wants Pa
  const Check checks[] = {
    { "ax", ax, -400.0f, 400.0f },   { "ay", ay, -400.0f, 400.0f },   { "az", az, -400.0f, 400.0f },
    { "gx", s.gx, -3000.0f, 3000.0f }, { "gy", s.gy, -3000.0f, 3000.0f }, { "gz", s.gz, -3000.0f, 3000.0f },
    { "temp", s.temperature, -40.0f, 85.0f },        // BME280 datasheet limits: outside = failed read
    { "pressure", pressPa, 30000.0f, 110000.0f },
    { "humidity", s.humidity, 0.0f, 100.0f },        // a BMP280 (no humidity) lands here as nan
    { "alt_gps", altGps, -1000.0f, 50000.0f },
    { "speed", speedMps, 0.0f, 1000.0f },
    { "vbat", vbat, 0.0f, 20.0f },
  };
  // "!(v >= lo && v <= hi)" is also true for nan, so nan can never get through
  for (const Check& c : checks) {
    if (!(c.v >= c.lo && c.v <= c.hi)) { *why = c.name; return 0; }
  }
  if (!(lat >= -90.0 && lat <= 90.0 && lon >= -180.0 && lon <= 180.0)) { *why = "lat/lon"; return 0; }

  int n = snprintf(out, cap,
                   "%lu,%lu,%.2f,%.2f,%.2f,%.1f,%.1f,%.1f,%.1f,%.0f,%.1f,%.6f,%.6f,%.1f,%.1f,%d,%d,%.2f\n",
                   (unsigned long)seq, (unsigned long)tMs,
                   ax, ay, az, s.gx, s.gy, s.gz,
                   s.temperature, pressPa, s.humidity,
                   lat, lon, altGps, speedMps,
                   sats, fix ? 1 : 0, vbat);
  if (n <= 0 || (size_t)n >= cap) { *why = "line too long"; return 0; }
  *why = nullptr;
  return (size_t)n;
}
// ---- END PACKET BUILDER ----

WiFiUDP udp;
uint32_t udpSeq = 0;                 // +1 for EVERY packet made, sent or not, so gaps show packet loss
uint32_t lastUdpTick = 0;
uint32_t pktSent = 0, pktSkipped = 0, pktSendFail = 0;
const char* lastSkipWhy = "";

// Last known GPS values. They are repeated while there is no fix (docs/packet-format.md).
// Before the very first fix there is nothing to repeat, so 0,0 goes out with fix = 0.
double lastLat = 0, lastLon = 0;
float lastAltGps = 0, lastSpeedMps = 0;

void updateGpsLastKnown() {
  if (gpsFixAvailable()) {
    lastLat = gps.location.lat();
    lastLon = gps.location.lng();
  }
  if (gpsAltitudeAvailable()) lastAltGps = (float)gps.altitude.meters();
  if (gpsSpeedAvailable()) lastSpeedMps = (float)gps.speed.mps();
}

bool networkReady() {
#if USE_PHONE_HOTSPOT
  return WiFi.status() == WL_CONNECTED;
#else
  return true;   // our own access point is always up
#endif
}

IPAddress udpTarget() {
  IPAddress ip;
  if (LAPTOP_IP[0] != 0 && ip.fromString(LAPTOP_IP)) return ip;
#if USE_PHONE_HOTSPOT
  return WiFi.broadcastIP();
#else
  return IPAddress(192, 168, 4, 255);   // broadcast address of the ESP32's own WiFi
#endif
}

void startNetwork() {
#if USE_PHONE_HOTSPOT
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);                 // WiFi power-saving adds delay to every packet
  WiFi.begin(HOTSPOT_SSID, HOTSPOT_PASS);
  Serial.printf("Joining hotspot \"%s\" ...\n", HOTSPOT_SSID);
  uint32_t t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < 15000) delay(250);
  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("Joined. ESP32 IP address: ");
    Serial.println(WiFi.localIP());
  } else {
    Serial.println("WARNING: hotspot not joined yet. It keeps trying in the background.");
  }
#else
  WiFi.mode(WIFI_AP);
  if (WiFi.softAP(wifiName, wifiPassword)) {
    Serial.println("Wi-Fi started!");
  } else {
    Serial.println("ERROR: Wi-Fi failed!");
  }
  Serial.print("Wi-Fi Network: ");
  Serial.println(wifiName);
  Serial.print("IP Address: ");
  Serial.println(WiFi.softAPIP());
#endif
}

// Called every UDP_PERIOD_MS from loop()
void sendTelemetryPacket(uint32_t now) {
  uint32_t seq = udpSeq++;
  getSnapshot();

  const char* why = nullptr;
  char line[220];
  size_t n = 0;

  if ((int32_t)(now - snap.tMs) > 300) {
    why = "sensor task not updating";     // never send a copy that is old
  } else {
    updateGpsLastKnown();
    int sats = (gps.satellites.isValid() && gps.satellites.age() < 5000) ? (int)gps.satellites.value() : 0;
#if USE_BATTERY_SENSE
    float vbat = snap.battV;
#else
    float vbat = BATT_PLACEHOLDER_V;
#endif
    n = buildPacket(line, sizeof(line), seq, now, snap,
                    lastLat, lastLon, lastAltGps, lastSpeedMps,
                    sats, gpsFixAvailable() ? 1 : 0, vbat, &why);
  }

  if (n == 0) {
    pktSkipped++;
    lastSkipWhy = why ? why : "unknown";
    return;
  }
  if (!networkReady()) {
    pktSendFail++;
    return;
  }
  udp.beginPacket(udpTarget(), UDP_PORT);
  udp.write((const uint8_t*)line, n);
  if (udp.endPacket()) pktSent++;
  else pktSendFail++;
}

// ========== SETUP ==========
void setup() {
  Serial.begin(115200);
  delay(1500);

  Serial.println();
  Serial.println("=== SMART DRONE BLACK BOX " FW_VERSION " ===");
  Serial.print("Reset reason: ");
  Serial.println(resetReasonStr(esp_reset_reason()));

  telMutex = xSemaphoreCreateMutex();
  logQueue = xQueueCreate(200, sizeof(LogRecord));   // ~4 s of rows at 50 Hz

  // Start I2C
  Wire.begin(I2C_SDA, I2C_SCL);
  Wire.setClock(I2C_CLOCK_HZ);

  // Start GPS (bigger buffer so SD/WiFi stalls can't overflow it)
  gpsSerial.setRxBufferSize(1024);
  gpsSerial.begin(9600, SERIAL_8N1, GPS_RX, GPS_TX);
  Serial.println("GPS serial started.");

  // Start BME280
  bmeOK = bme.begin(BME_ADDR);
  Serial.println(bmeOK ? "BME280 CONNECTED" : "ERROR: BME280 NOT FOUND");
  if (bmeOK) {
    configureBME();
    if (captureBaseline()) {
      Serial.println("Relative altitude calibrated.");
    } else {
      Serial.println("WARNING: could not read pressure for altitude baseline.");
    }
  }

  // Start BMI270
  imuOK = (imu.beginI2C(IMU_ADDR, Wire) == BMI2_OK);
  Serial.println(imuOK ? "BMI270 CONNECTED" : "ERROR: BMI270 NOT FOUND");

#if CONFIGURE_IMU_RATE
  if (imuOK) {
    // Check the exact names in SparkFun_BMI270_Arduino_Library.h before enabling
    imu.setAccelODR(BMI2_ACC_ODR_200HZ);
    imu.setGyroODR(BMI2_GYR_ODR_200HZ);
  }
#endif

  if (imuOK) calibrateBMI270();

  // Start MicroSD
#if USE_SD
  SPI.begin(SPI_SCK_PIN, SPI_MISO_PIN, SPI_MOSI_PIN, SD_CS);
  sdOK = SD.begin(SD_CS, SPI);
  if (sdOK) {
    Serial.println("MicroSD detected!");
    logActive = openNewLogFile();
    loggingOK = logActive;
    Serial.println(logActive ? "CSV logging ready!" : "ERROR: CSV logging failed!");
  } else {
    Serial.println("ERROR: MicroSD not detected! (no SD retries; insert the card and reboot)");
  }
#else
  Serial.println("SD logging is OFF (USE_SD 0): running without an SD card.");
#endif

  // Start WiFi (own access point, or your phone hotspot)
  startNetwork();

  server.on("/", HTTP_GET, handleRoot);
  server.on("/files", HTTP_GET, handleFiles);
  server.on("/download", HTTP_GET, handleDownload);
  server.onNotFound(handleNotFound);
  server.begin();

  Serial.print("Sending live packets to ");
  Serial.print(udpTarget());
  Serial.print(":");
  Serial.println(UDP_PORT);
#if !USE_BATTERY_SENSE
  Serial.printf("NOTE: battery sensing is OFF. The dashboard gets a FIXED %.2f V placeholder, not a measurement.\n",
                BATT_PLACEHOLDER_V);
#endif

  // Sensor task: same core as loop(), higher priority, so it is never starved
  xTaskCreatePinnedToCore(sensorTask, "sensorTask", 10240, NULL, 3, NULL, 1);

  Serial.println("SYSTEM READY!");
}

// ========== MAIN LOOP ==========
void loop() {
  // Keep processing GPS data
  while (gpsSerial.available()) {
    gps.encode(gpsSerial.read());
  }

  // Dashboard / API requests
  server.handleClient();

  // Write queued rows to the SD card
  serviceLogging();

  // Live packet to the laptop, 10 per second (if we fell behind, do not send a burst: just resync)
  uint32_t tick = millis();
  if (tick - lastUdpTick >= UDP_PERIOD_MS) {
    lastUdpTick = (tick - lastUdpTick > 3 * UDP_PERIOD_MS) ? tick : lastUdpTick + UDP_PERIOD_MS;
    sendTelemetryPacket(tick);
  }

  // Serial Monitor status
  uint32_t now = millis();
  if (now - lastSerial >= SERIAL_PERIOD_MS) {
    lastSerial = now;
    getSnapshot();
    char warn[300];
    buildWarnings(snap.flagsShown | loopFlags(), warn, sizeof(warn));

    Serial.println();
    Serial.println("----- LIVE BLACK BOX -----");
    Serial.printf("Packet: %lu   Uptime: %lu ms\n", (unsigned long)snap.packetId, (unsigned long)now);
    Serial.printf("Temperature: %.2f  Pressure: %.2f  Humidity: %.2f\n", snap.temperature, snap.pressure, snap.humidity);
    Serial.printf("Relative Altitude: %.2f m  Vertical Speed: %.2f m/s\n", snap.relAlt, snap.vSpeed);
    Serial.printf("Acceleration: %.2f g (peak %.2f)  Rotation: %.2f dps\n", snap.totalG, snap.maxG, snap.rotRate);
    Serial.printf("Roll: %.2f  Pitch: %.2f\n", snap.roll, snap.pitch);
#if USE_BATTERY_SENSE
    Serial.printf("Battery: %.2f V\n", snap.battV);
#else
    Serial.printf("Battery: sensing OFF (dashboard gets a fixed %.2f V placeholder)\n", BATT_PLACEHOLDER_V);
#endif
    Serial.printf("UDP packets: sent=%lu skipped=%lu send-failed=%lu%s%s\n",
                  (unsigned long)pktSent, (unsigned long)pktSkipped, (unsigned long)pktSendFail,
                  lastSkipWhy[0] ? "   last skip reason: bad " : "", lastSkipWhy);
    Serial.print("GPS Fix: ");
    Serial.println(gpsFixAvailable() ? "YES" : "WAITING");
    Serial.print("SD Logging: ");
#if USE_SD
    Serial.println(sdOK && loggingOK ? "ACTIVE" : "ERROR");
#else
    Serial.println("OFF (USE_SD 0)");
#endif
    Serial.printf("Dropped: %lu  Lost rows: %lu\n", (unsigned long)droppedRecords, (unsigned long)rowsLost);
    Serial.print("Warnings: ");
    Serial.println(warn);
  }

  delay(1);   // yield so the idle task and WiFi stack get time
}
