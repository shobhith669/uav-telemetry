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

The dashboard has three tabs: FLIGHT (3D simulation and the nine cards), GRAPHS (history) and MAP (flight track).
The page always fits the window. Only the left side scrolls; the alert and link panel on the right stays put.
The MAP tab shows a metre grid, so it works with no internet. Press LOCAL to show your own testing area (free, saved
from OpenStreetMap, works offline; see the next section). Press TILES to show real map tiles
(OpenStreetMap) when you are online. For heavy use later, switch to another tile provider (see dashboard/map.js).
Leaflet (the map library) is in dashboard/vendor/leaflet and ECharts (the graphs) in dashboard/vendor, so nothing loads from the internet.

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

## Run with the real ESP32 (through the bridge)
Terminal 1 is the same backend. In Terminal 2 run the bridge instead of the simulator:  python simulator/esp32_bridge.py
The laptop must be on the ESP32's WiFi. The bridge asks http://192.168.4.1/data five times a second, converts the values to the
packet format and sends them to UDP port 5005, so the dashboard works exactly as with the simulator.
Until the GPS has its first fix, the bridge sends position 0,0. The dashboard treats that as "no position yet" (the map shows
no marker). Indoors there is usually no fix, so the GPS alert stays red: that is correct.
The Google and TILES map pictures need internet. While the laptop is on the ESP32's WiFi it usually has none, so the map stays on
the grid. To get Google as well, give the laptop a second connection (Ethernet or USB tethering from a phone).

## Run without the dashboard (text only)
Terminal 1 (receiver + alerts):  python -m backend.app.receiver
Terminal 2 (simulated drone):    python simulator/drone_sim.py
To just watch raw packets, run python simulator/udp_listener.py instead of the receiver.
Only one program can use UDP port 5005 at a time (the backend, the receiver or the listener).

## Test
python -m pytest -q