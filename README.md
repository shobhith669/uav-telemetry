# UAV Flight Data Recorder ("Black Box")

A flight data recorder for a small drone, built by first-year students at RVCE.

- A small computer board (an **ESP32**) on the drone reads its sensors (motion, air pressure, temperature, GPS) and sends the readings over WiFi **10 times a second**.
- A **laptop** receives them, checks them, works out extra values (height, tilt, speed, flight phase, battery estimate), raises alerts when something looks wrong, and shows everything **live in a web browser**.

You do not need a drone to try it. A **simulator** pretends to be the drone, so anyone can run the whole system on a laptop in about 10 minutes.

---

## Which way do you want to run it?

| I have... | Follow | What you get |
| --- | --- | --- |
| Only a laptop (no drone, no parts) | **Part 2: run with simulated data** | A fake flight that looks exactly like real data. Perfect for learning, testing and demos. |
| The drone electronics (ESP32 and sensors) | **Part 3: run with real data** | Live data from the real sensors. |

Both ways need **Part 1** first (installing the program). It is done once per laptop.

---

## Part 1: Install the program (once)

### 1.1 Install Python
1. Go to https://www.python.org/downloads/ and download Python **3.10 or newer**.
2. Run the installer. **On the first screen, tick the box "Add python.exe to PATH"**, then click Install Now. (macOS and Linux: the installer or your package manager does this.)
3. Check it worked. Open a terminal (on Windows: press the Windows key, type **PowerShell**, press Enter) and type:
   ```
   python --version
   ```
   You should see something like `Python 3.12.4`. On macOS and Linux use `python3` wherever this guide says `python`.

### 1.2 Get the project
Pick one:
- **With git:** `git clone https://github.com/shobhith669/uav-telemetry.git`
- **Without git:** open https://github.com/shobhith669/uav-telemetry, click the green **Code** button, then **Download ZIP**, and unzip it.

Open the project folder in the terminal. Example (change the path to where yours is):
```
cd E:\dev\uav-telemetry
```
Everything below is typed **in this folder**. If a command says a file "is not found", you are probably in the wrong folder (`dir` on Windows or `ls` on macOS and Linux shows what is in the current folder; you should see `backend`, `dashboard`, `simulator` and `README.md`).

### 1.3 Install the libraries
This creates a private space for the project's libraries so nothing else on your computer is touched.

**Windows (PowerShell):**
```
python -m venv .venv
.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
```

**macOS and Linux:**
```
python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install -r requirements.txt
```

After the second command the line in your terminal starts with `(.venv)`. That means it is active. **Every time you open a new terminal, run the "activate" line again** (`.venv\Scripts\Activate.ps1` on Windows, `source .venv/bin/activate` on macOS and Linux) before running the program.

The install takes a few minutes and prints a lot of text. That is normal.

### 1.4 Check the install
```
python -m pytest -q
```
The last line should say `... passed` (for example `92 passed`) and nothing should say `failed`. If so, the program is installed correctly.

---

## Part 2: Run with simulated data (no hardware needed)

You need **two terminals** open in the project folder, both with `(.venv)` active (see 1.3). Start the backend first.

### Terminal 1: the backend (the program that receives data and serves the web page)
```
python -m uvicorn backend.app.main:app --port 8000
```
You should see:
```
Listening for the drone on UDP 5005. Open http://localhost:8000 in your browser.
INFO:     Uvicorn running on http://127.0.0.1:8000
```
Leave this terminal running.

### Terminal 2: the simulated drone
```
python simulator/drone_sim.py
```
This starts sending a fake 160-second flight (take-off, climb, a circle, descent, landing) and repeats it. It includes a few **deliberate faults** (for example a GPS drop-out and a fast descent) so you can see the alerts working. For a clean flight with no faults add `--no-faults`:
```
python simulator/drone_sim.py --no-faults
```

### Open the dashboard
Open a web browser (Chrome, Edge or Firefox) and go to:

**http://localhost:8000**

Within a second or two you should see:
- the top-left says **LINK OK** and the flight timer **T+** counts up,
- a 3D drone that tilts and turns,
- numbers changing in the cards,
- **PACKET RATE** around **10 Hz** in the panel on the right.

Click the tabs (FLIGHT, GRAPHS, MAP, ANALYSIS, TRAJECTORY, RAW DATA, LIMITS) to look around. Section "What each tab shows" below explains them.

### Stop it
Click each terminal and press **Ctrl+C**. Stop the simulator first or last, it does not matter.

---

## Part 3: Run with real data (drone electronics)

### 3.1 What you need

| Part | Needed? | What happens without it |
| --- | --- | --- |
| **ESP32** development board and a USB cable | Yes | Nothing works. Use Part 2. |
| **BMI270** motion sensor | Yes | Every packet is rejected. Use Part 2. |
| **BME280** pressure, temperature and humidity sensor (not a BMP280, which has no humidity) | Yes | Every packet is rejected. |
| **NEO-7M** GPS module | Optional | Height, tilt and graphs work. There is no position, the MAP stays empty and the GPS alert stays red. |
| **microSD** card module | Optional | Live data still works. Only the log file on the card is missing. Set `USE_SD` to `0` (see 3.3). |
| **Battery** voltage divider | Optional | The battery card shows a fixed placeholder of **4.00 V**, not the real battery. |
| A laptop with WiFi | Yes | |

If you are missing one of the "Yes" parts, run Part 2 instead.

### 3.2 Wire it
The firmware expects exactly this wiring (the same numbers are in the `#define` lines near the top of `firmware/fdr_firmware/fdr_firmware.ino`):

| Part | Part's pin | ESP32 pin |
| --- | --- | --- |
| BMI270 and BME280 (both share the same two I2C wires) | SDA, SCL | **GPIO21**, **GPIO22** |
| BMI270 and BME280 | VCC, GND | the supply your module needs (usually 3.3 V), and GND |
| GPS module (NEO-7M) | TX | **GPIO33** |
| GPS module | RX | not connected |
| GPS module | VCC, GND | VIN (5 V from USB), GND |
| microSD module | CS | **GPIO27** |
| microSD module | SCK | **GPIO25** |
| microSD module | MISO | **GPIO26** |
| microSD module | MOSI | **GPIO23** |
| Battery divider (later) | middle of the divider | **GPIO34** |

Power the board from the USB cable (laptop or power bank). If you wire something differently, change the matching `#define` line in the sketch before you upload it.

### 3.3 Put the program on the ESP32
1. Install the **Arduino IDE** from https://www.arduino.cc/en/software.
2. Add the ESP32 boards: **File > Preferences**, and in "Additional boards manager URLs" paste
   `https://espressif.github.io/arduino-esp32/package_esp32_index.json`. Then **Tools > Board > Boards Manager**, search **esp32**, and install **esp32 by Espressif Systems**.
3. Add the libraries: **Tools > Manage Libraries**, search and install each of these:
   - **Adafruit BME280 Library** (say yes when it offers to install Adafruit Unified Sensor too)
   - **SparkFun BMI270 Arduino Library**
   - **TinyGPSPlus** (by Mikal Hart)
4. Open the file `firmware/fdr_firmware/fdr_firmware.ino` in the Arduino IDE.
5. **No SD card module?** Find the line `#define USE_SD 1` near the top and change it to `#define USE_SD 0`.
6. Choose **Tools > Board > ESP32 Arduino > ESP32 Dev Module**, and under **Tools > Port** choose the port that appeared when you plugged the board in.
7. Click the **Upload** arrow (top left). If the bottom of the window says `Connecting......`, hold the **BOOT** button on the ESP32 until the upload starts.
8. When it says "Done uploading", open **Tools > Serial Monitor** and set the speed (bottom right) to **115200**. **Keep the board still and flat for about two seconds** while it calibrates. You should see lines like:
   ```
   BME280 CONNECTED
   BMI270 CONNECTED
   SYSTEM READY!
   UDP packets: sent=... skipped=0
   ```
   `skipped` should stay at 0. If it grows, the line "last skip reason" names the sensor that gave a bad value.

### 3.4 Connect the laptop to the drone
1. The ESP32 creates its own WiFi network called **Drone_BlackBox**. Join it from the laptop like any WiFi. The password is the line `wifiPassword` near the top of the sketch.
2. Your laptop will have **no internet** while it is on this network. That is fine: the dashboard does not need internet.
3. *(Other option, mostly for development)*: to use your phone's hotspot instead, set `#define USE_PHONE_HOTSPOT 1` in the sketch, create a file `firmware/fdr_firmware/secrets.h` containing
   ```
   #define HOTSPOT_SSID "your hotspot name"
   #define HOTSPOT_PASS "your hotspot password"
   ```
   and upload again. Never commit `secrets.h` (git ignores it).

### 3.5 Start the dashboard
Open **one** terminal in the project folder (with `(.venv)` active) and run **only the backend**:
```
python -m uvicorn backend.app.main:app --port 8000
```
**Do not start the simulator** (two senders would mix their data).

The first time, Windows shows a **firewall** window. Tick **both** Private and Public networks and click **Allow access**. Without this, the data cannot reach the program.

Open **http://localhost:8000**. You should see **LINK OK**, **PACKET RATE** about **10 Hz**, and **G-FORCE about 1.00 g** while the board lies still.

### 3.6 First-time checks (do these once)
- **Tilt test:** open the **RAW DATA** tab and tilt the board by hand. Flat: `az` is about **+9.8**. Nose up: `ax` goes **positive**. Right side down: `ay` goes **positive**. If one has the wrong sign, ask the person who owns the firmware to fix `mapAxes()` in the sketch.
- **GPS:** take the board **outdoors with a clear view of the sky**. The first fix can take about 30 seconds. Indoors there is no fix: that is normal, not a fault. Then the MAP and TRAJECTORY tabs start drawing.
- **Battery:** until the voltage divider is wired and `USE_BATTERY_SENSE` is set to `1`, the battery value is a fixed 4.00 V and the battery estimate is not meaningful.

### 3.7 What gets saved
Every valid packet is saved on the laptop in `data/raw/flight_<date>_<time>.csv`. These files are for your use (for example training the anomaly model, see the advanced guide). They are not uploaded to GitHub.

---

## What each tab shows

| Tab | What it shows |
| --- | --- |
| **FLIGHT** | A 3D drone that tilts and turns like the real one, and cards for battery, tilt, G-force, vertical speed, temperature, GPS, height, speed and heading. |
| **GRAPHS** | Eight live graphs with the warning and critical zones shaded. |
| **MAP** | Where the drone has been (needs GPS). Works with no internet. |
| **ANALYSIS** | Flight phase (ground, climb, cruise...), health score, anomaly score, battery estimate, time to fly home, flight summary and a list of events. |
| **TRAJECTORY** | The flight path in 3D, in metres from the take-off point, with a guess of where the drone will be in 10 seconds. |
| **RAW DATA** | The 18 numbers of the newest packet exactly as the drone sent them. |
| **LIMITS** | Change when WARNING and CRITICAL alerts appear. Press SAVE LIMITS. |

The panel on the right always shows the active alerts (critical first) and the link status. The page also works on tablets and phones.

---

## If something goes wrong

| What you see | What to do |
| --- | --- |
| `python` is "not recognized" | Python was installed without "Add to PATH". Run the installer again and choose Modify or Repair, tick the box. Then open a **new** terminal. |
| PowerShell says "running scripts is disabled" when you activate `.venv` | Type `Set-ExecutionPolicy -Scope Process Bypass` and press Enter, then run the activate line again. |
| "Application Control policy has blocked this file" | Windows Security > App & browser control > Smart App Control > Off. |
| `No module named ...` | `(.venv)` is not active in this terminal. Run the activate line (see 1.3). |
| "address already in use" | Another copy of the backend (or the simulator's listener) is still running. Close the other terminals, or press Ctrl+C in them, and try again. Only one program can use port 5005 at a time. |
| The page says **WAITING FOR DATA** or **OFFLINE** | Nothing is arriving. Simulator: is Terminal 2 running, and was the backend started first? Real drone: is the laptop on **Drone_BlackBox**? Did you allow the firewall (3.5)? |
| The page does not load at all | Is Terminal 1 running? Use exactly `http://localhost:8000`. Press **Ctrl+F5** to refresh. |
| Real drone: LINK OK never appears | Stop the backend and run `python simulator/udp_listener.py`. If it prints lines, the data arrives and the problem is the backend; if it prints nothing, check the WiFi and firewall. Some phone hotspots block broadcasts: set `LAPTOP_IP` in the sketch to the laptop's address (type `ipconfig` and read "IPv4 Address") and upload again. |
| Real drone: `skipped` keeps growing in the Serial Monitor | A sensor gives a bad value. Read "last skip reason". A BMP280 instead of a BME280 causes this. |
| Real drone: "MicroSD not detected" | The SD wiring is wrong or there is no card. Live data still works. Set `USE_SD` to `0` to hide the message. |
| Arduino upload fails | Hold the **BOOT** button while it says `Connecting......`, check the Port, try another USB cable (some only charge). |
| MAP is empty | No GPS fix yet. Go outdoors, or use the simulator. |

---

## More information

- **[docs/advanced-guide.md](docs/advanced-guide.md):** every tab in detail, saving your testing area from OpenStreetMap as a local map, optional Google Maps, training the anomaly model, older firmware and the bridge.
- **[docs/packet-format.md](docs/packet-format.md):** the 18 numbers the drone sends.
- **[docs/websocket-message.md](docs/websocket-message.md):** what the backend sends to the dashboard.
- **config/thresholds.yaml:** the alert limits (you can also change them in the LIMITS tab).

### How the pieces fit together
```
ESP32 on the drone  --WiFi, one line of 18 numbers, 10 times a second-->  backend (Python) on the laptop
simulator (no hardware) ---------------the same line, same port-------->  backend (Python) on the laptop
backend  --live over a WebSocket-->  dashboard in your browser (http://localhost:8000)
```
The backend cannot tell the simulator from the real drone. That is why the whole system can be tested without a drone.

### Project folders
```
backend/     the Python program (receives, checks, analyses, serves the page)
dashboard/   the web page (HTML, CSS, JavaScript)
simulator/   the fake drone, and tools to watch raw packets
firmware/    the program that runs on the ESP32
config/      alert limits
docs/        the written agreements and the advanced guide
tools/       training the anomaly model
data/raw/    your recorded flights (kept on your laptop only)
```
