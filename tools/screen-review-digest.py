"""Fingerprint an independently reviewed, already sanitized screen reference."""

import argparse
from pathlib import Path

from PIL import Image

from game_automation.plugin_sdk.screen_encoding import screen_png
from game_automation.utilities.values import digest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reference", type=Path, help="Already sanitized and reviewed local PNG")
    args = parser.parse_args()
    with Image.open(args.reference, formats=("PNG",)) as source:
        print(digest(screen_png(source)))


if __name__ == "__main__":
    main()
