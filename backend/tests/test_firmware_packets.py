"""The ESP32 firmware (firmware/fdr_firmware/fdr_firmware.ino) and the backend must agree on the packet.

The three lines below were made by the firmware's own buildPacket() function, compiled on a PC (the function is
self-contained on purpose) and fed these readings: level and still at 911.5 hPa, with and without a GPS fix,
and moving at 6.7 m/s. If someone changes the packet in the firmware or in the parser, these
tests tell them before the drone does.
"""
import dataclasses
import re
from pathlib import Path

from backend.app.parser import Packet, parse_packet
from backend.app.pipeline import Pipeline

INO = Path(__file__).resolve().parents[2] / "firmware" / "fdr_firmware" / "fdr_firmware.ino"

FROM_FIRMWARE = [
    "1,100,0.10,-0.20,9.81,0.1,-0.2,0.0,31.4,91150,58.2,12.923700,77.498900,880.0,0.0,11,1,4.00",   # level, GPS fix
    "2,200,0.10,-0.20,9.81,0.1,-0.2,0.0,31.4,91150,58.2,0.000000,0.000000,0.0,0.0,0,0,4.00",        # no fix yet: 0,0
    "3,300,0.10,-0.20,9.81,0.1,-0.2,0.0,31.4,91150,58.2,12.923900,77.499200,960.0,6.7,10,1,3.41",   # moving
]


def test_the_firmware_lines_are_valid_packets():
    for line in FROM_FIRMWARE:
        pkt = parse_packet(line)
        assert pkt is not None, line
        assert abs(pkt.az - 9.81) < 0.01          # m/s^2: the firmware converts g once, so a level board reads +9.81


def test_the_firmware_lines_go_through_the_whole_pipeline():
    p = Pipeline()
    for i, line in enumerate(FROM_FIRMWARE):
        msg = p.handle_datagram((line + "\n").encode(), 1_000_000 + i * 100, i * 0.1)
        assert msg is not None and msg["type"] == "telemetry"
        assert abs(msg["accel_total_g"] - 1.0) < 0.02          # about 1.00 g at rest, not 9.81 g
    assert msg["fix"] == 1 and msg["speed_mps"] == 6.7


def test_the_field_list_in_the_sketch_matches_the_parser():
    text = INO.read_text(encoding="utf-8", errors="replace")
    names = ",".join(f.name for f in dataclasses.fields(Packet))
    assert names in text, "the packet field list in fdr_firmware.ino differs from backend/app/parser.py"


def test_no_two_wires_share_a_pin_and_the_pins_can_do_their_job():
    """A rewiring mistake in the #define lines (two wires on one pin, an output on an input-only pin) is caught here."""
    text = INO.read_text(encoding="utf-8", errors="replace")
    pins = {name: int(num) for name, num in re.findall(r"^#define\s+(SD_CS|GPS_RX|GPS_TX|I2C_SDA|I2C_SCL|SPI_SCK_PIN|SPI_MISO_PIN|SPI_MOSI_PIN|BATT_PIN)\s+(\d+)", text, re.M)}
    assert len(pins) == 9, pins
    assert len(set(pins.values())) == len(pins), "two wires use the same pin: " + str(pins)
    input_only = range(34, 40)        # GPIO34 to GPIO39 can only read
    flash_pins = range(6, 12)         # GPIO6 to GPIO11 are the ESP32's own flash memory
    for name, pin in pins.items():
        assert pin not in flash_pins, name + " is on a flash pin"
        if name not in ("GPS_RX", "SPI_MISO_PIN", "BATT_PIN"):         # these three only read
            assert pin not in input_only, name + " must be able to send but GPIO" + str(pin) + " is input-only"
