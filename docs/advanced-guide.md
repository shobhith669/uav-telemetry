# Advanced guide: every dashboard tab, maps, anomaly model and firmware details

This is the detailed reference. For the step-by-step "how do I run it" guide, start with the README.md in the project folder.

## Setup (Windows)
python -m venv .venv
.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt

Use `python -m pip`, `python -m uvicorn`, `python -m pytest` (not the bare commands).
If imports fail with "Application Control policy has blocked this file",
turn off Smart App Control (Windows Security > App & browser control).

## Run the dashboard (always from the project folder, in two terminals)
Terminal 1 (backend + dashboard):  python -m uvicorn backend.app.main:app --port 8000
Terminal 2 (simulated drone):      python simulator/drone_sim.py
Then open http://localhost:8000 in the browser (Ctrl+F5 after editing the dashboard files).
Stop each terminal with Ctrl+C. Start the backend first. The simulator loops a 160 s flight with
faults; add --no-faults for a clean flight.

The dashboard has seven tabs: FLIGHT (3D simulation and the nine cards), GRAPHS (history), MAP (flight track),
ANALYSIS (flight phase, health, anomaly score, battery and return estimate, top view, summary and event timeline),
TRAJECTORY (the path in 3D, in metres from home), RAW DATA (the 18 packet fields) and LIMITS (change the alert limits).
The page works on a laptop, a tablet and a phone: below 760 px wide everything stacks and the page scrolls.
The page always fits the window. Only the left side scrolls; the alert and link panel on the right stays put.
The MAP tab shows a metre grid, so it works with no internet. Press LOCAL to show your own testing area (free, saved
from OpenStreetMap, works offline; see the next section). Press TILES to show real map tiles
(OpenStreetMap) when you are online. For heavy use later, switch to another tile provider (see dashboard/map.js).
Leaflet (the map library) is in dashboard/vendor/leaflet and ECharts (the graphs) in dashboard/vendor, so nothing loads from the internet.

## TRAJECTORY, RAW DATA and LIMITS tabs
- TRAJECTORY draws where the drone has been, in metres from HOME (the first GPS fix), coloured by height. Buttons: 3D, TOP, SIDE,
  zoom, CLEAR PATH. Drag to turn the picture (arrow keys and + / - work too). The yellow circle is where it will be in 10 s if it keeps
  going the way it is going; a red cross is where it would hit the ground while it is descending. The six cards show height, distance
  from home, distance flown, 3D speed, course and how sure the position is (PREDICTED means the GPS is old and the position is a guess).
  The numbers come from backend/app/trajectory.py. There is no compass, so this is the direction of travel, not where the nose points.
- RAW DATA shows the newest packet as the drone sent it: the 18 fields with units and meaning. PAUSE freezes the table so you can read it,
  COPY LINE copies the packet text. Values marked OLD are the last known GPS values (the GPS has no fix).
- LIMITS changes when WARNING and CRITICAL alerts appear. Press SAVE LIMITS: the new limits work at once and are written to
  config/thresholds.yaml (so they stay after a restart, and git shows the change). A wrong value (critical on the wrong side of
  warning, text instead of a number) is refused with a message and nothing changes. UNDO CHANGES puts the saved numbers back.
  The limits are the aerospace teammate's: agree changes with them, and commit config/thresholds.yaml so everyone has the same ones.


## ANALYSIS tab and the anomaly model
The backend works out the flight phase (ground, climb, cruise, hover, descent, landing), a health score, a rough battery
estimate and the time needed to fly home (backend/app/analysis.py). The ANALYSIS tab shows them with a top view,
a height graph, a flight summary and a list of events. No firmware change is needed.
Every valid packet is saved to data/raw/flight_<date>_<time>.csv (git-ignored: flight data stays on your laptop).
To get an anomaly score, record several NORMAL flights (or run the simulator with --no-faults for a few minutes), then from the project folder:
    python -m tools.train_anomaly data/raw/flight_*.csv
and restart the backend. This writes models/anomaly.joblib. Until then the ANOMALY card says NO MODEL.
The battery estimate says FLAT while the firmware sends the fixed 4.00 V placeholder (USE_BATTERY_SENSE 0).

## LOCAL map of your testing area (free, works with no internet)
LOCAL draws the roads, paths, buildings, water and green areas of your own testing area from a file saved from OpenStreetMap.
OpenStreetMap data is free to copy and use if you credit OpenStreetMap; the map shows the credit by itself while LOCAL is on.
You do the export once:
1. Open https://www.openstreetmap.org and zoom in on your testing area. The export only works when you are zoomed in.
2. Click Export (top bar), then "Manually select a different area", and drag a box around your testing ground and a bit around it.
   Keep it small. If the site says the area is too large, draw a smaller box.
3. Press the Export button. A file ending in .osm is downloaded.
4. Save it as dashboard/maps/testarea.osm (exactly this name, inside the folder dashboard/maps).
5. Refresh the dashboard (Ctrl+F5), open MAP and press LOCAL. No restart is needed.
If something is missing on the map (a path, a building), it is missing on OpenStreetMap. Anyone can add it for free at openstreetmap.org.
After a new export, press Ctrl+F5 again. If LOCAL fails, a red note at the top of the map says why and the grid comes back:
- NO LOCAL MAP: the file is not at dashboard/maps/testarea.osm (check the name, it must not end in .osm.txt).
- FILE NOT READABLE: export it again from openstreetmap.org (do not open and re-save it in another program).
- NOTHING TO DRAW: the box had no roads, buildings or water in it; draw a bigger box.
Limits: big lakes or parks made of several pieces may show only as outlines, and holes inside areas are not cut out.
The file is public map data, not a secret, so it is fine to commit it to git.

## Google Maps on the MAP tab (optional)
Without a key the MAP tab still works (GRID, or TILES from OpenStreetMap). To get GOOGLE (ROAD / SAT / HYBRID pictures):
1. Sign in at https://console.cloud.google.com and create a project (any name, for example "uav-telemetry").
2. Billing: link a billing account to the project. Google asks for a card even though the first part of the monthly use is free.
   Then set a budget alert (Billing > Budgets & alerts) so you are told before any cost.
3. Open "Maps JavaScript API" in the console and press Enable.
4. Google Maps Platform > Keys & Credentials > Create credentials > API key. Under API restrictions keep only "Maps JavaScript API".
5. Open the new key and set Application restrictions to "Websites" with this entry: http://localhost:8000/*
   (This means the key only works for pages served by your own computer, so it is useless to anyone who copies it.)
6. Create the file config/google_maps_key.txt and paste the key as its only line. NEVER put the key in any other file:
   this repository is public. The file is listed in .gitignore, so git does not upload it.
   (Instead of the file you may set the variable GOOGLE_MAPS_API_KEY before starting the backend.)
7. Refresh the page, open MAP and press GOOGLE. No restart is needed.
Google is only contacted when you press GOOGLE. If anything fails, the grid comes back by itself and a red note says why.
Google Maps needs internet, so for the demo keep GRID as the plan B.

If GOOGLE does not work, the red note at the top of the map tells you which case it is:
- NO GOOGLE KEY: the key file is missing, empty or in the wrong folder (it must be config/google_maps_key.txt).
- DID NOT LOAD: no internet, or a firewall blocks maps.googleapis.com.
- REJECTED THE KEY: press F12, open Console and read Google's message. Usual causes: the Maps JavaScript API is not enabled
  (ApiNotActivatedMapError), billing is not on (BillingNotEnabledMapError), or the website entry does not match the address
  in the browser bar (RefererNotAllowedMapError; open the page as http://localhost:8000 exactly, not 127.0.0.1).
  After changing settings in the console, wait a few minutes and press Ctrl+F5.

## Run with the real ESP32
The firmware (firmware/fdr_firmware/fdr_firmware.ino) reads the sensors, logs to the SD card, and sends the 18-field packet of
docs/packet-format.md 10 times per second over WiFi (UDP port 5005). The backend and dashboard need no change: they cannot tell it
from the simulator.
1. Arduino IDE, board "ESP32 Dev Module". Install the libraries Adafruit BME280 (with Adafruit Unified Sensor), SparkFun BMI270
   and TinyGPSPlus. No SD card module wired? Set `#define USE_SD 0` near the top of the sketch.
2. Flash it. Open the Serial Monitor (115200) and keep the board still and level while it calibrates. You want
   "BME280 CONNECTED", "BMI270 CONNECTED" and "SYSTEM READY!". Every 2 s it prints "UDP packets: sent=... skipped=...".
   skipped should stay 0; if not, "last skip reason" names the sensor value that was unusable.
3. Join the laptop to the WiFi "Drone_BlackBox" (password in the .ino). The laptop loses internet; the dashboard does not need it
   (use the GRID or LOCAL map). To use your phone's hotspot instead: set USE_PHONE_HOTSPOT 1 in the .ino and put the hotspot name and
   password in firmware/fdr_firmware/secrets.h (create it; git ignores it):
       #define HOTSPOT_SSID "name"
       #define HOTSPOT_PASS "password"
4. Start the backend only: python -m uvicorn backend.app.main:app --port 8000. Do NOT start the simulator or the bridge.
5. Open http://localhost:8000. Expect LINK OK, PACKET RATE about 10 Hz and G-FORCE about 1.00 g at rest.
If nothing arrives: the first time, Windows asks about the firewall: allow Python on Private AND Public networks. Stop the backend and
run python simulator/udp_listener.py to see raw packets. If the laptop does not see the broadcast (some hotspots block it), set
LAPTOP_IP in the .ino to the laptop's address (ipconfig).
Things to know:
- Battery: until the voltage divider is wired and USE_BATTERY_SENSE is 1, the battery card shows a FIXED 4.00 V placeholder.
- Axes: do the hand-tilt test once (RAW DATA tab): level gives az about +9.81, nose up gives positive ax, right wing down gives
  positive ay. If a sign is wrong, fix mapAxes() in the .ino and flash again.
- GPS: indoors there is no fix (red GPS alert, empty map, TRAJECTORY waiting). Test outdoors with a clear sky; the first fix can take
  about 30 s. Before the first fix the firmware sends position 0,0, which the dashboard treats as "no position yet".
- SD card logs: http://192.168.4.1/files (only downloadable while the drone is still on the ground). The SD file is a richer 50 Hz CSV,
  not the 18-field line (see docs/packet-format.md).
- TILES and GOOGLE maps need internet. While the laptop is on the ESP32's WiFi it has none; give it a second connection
  (Ethernet or USB tethering from a phone) if you want them.

### Wiring of the current build (must match the #define lines near the top of the .ino)
| Part | Part's pin | ESP32 pin |
| --- | --- | --- |
| BMI270 and BME280 (share the two I2C wires) | SDA, SCL | GPIO21, GPIO22 |
| GPS module (NEO-7M) | TX | GPIO33 |
| GPS module | RX | not connected |
| GPS module | VCC, GND | VIN (5 V via USB), GND |
| microSD module | CS | GPIO27 |
| microSD module | SCK | GPIO25 |
| microSD module | MISO | GPIO26 |
| microSD module | MOSI | GPIO23 |
| Battery voltage divider (later) | middle of the divider | GPIO34 (USE_BATTERY_SENSE 1) |
If you rewire anything, change the matching #define in the .ino, flash again, and update this table.
The dashboard data does not depend on the SD card: if the card is missing or the SD pins are wrong, the Serial Monitor says
"MicroSD not detected" and the live packets still go out.

### Older firmware: the bridge
If the ESP32 still runs the OLD sketch that serves http://192.168.4.1/data (JSON), run the bridge instead of the simulator (backend first, as usual):
python simulator/esp32_bridge.py. It asks /data five times a second, converts the values to the packet format and sends them to UDP port
5005. The new firmware has no /data page, so the bridge is not needed with it. To tell which firmware is on the board, open
http://192.168.4.1/data: JSON means old (use the bridge), "not found" means new (UDP).

## Run without the dashboard (text only)
Terminal 1 (receiver + alerts):  python -m backend.app.receiver
Terminal 2 (simulated drone):    python simulator/drone_sim.py
To just watch raw packets, run python simulator/udp_listener.py instead of the receiver.
Only one program can use UDP port 5005 at a time (the backend, the receiver or the listener).

## Test
python -m pytest -q