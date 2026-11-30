"""Identify native engine candidates from the APK's library inventory."""

from zipfile import ZipFile


SUPPORTED_ABIS = frozenset({"arm64-v8a", "armeabi-v7a", "x86", "x86_64", "riscv64"})
ENGINE_LIBRARIES = {
    "libcocos.so": "cocos",
    "libcocos2d.so": "cocos",
    "libcocos2dcpp.so": "cocos",
    "libcocos2dlua.so": "cocos",
    "libcocos2djs.so": "cocos",
    "libunity.so": "unity",
    "libil2cpp.so": "unity",
    "libUE4.so": "unreal",
    "libUnreal.so": "unreal",
}


def inspect_engine(apk):
    """Use archive metadata only so inventory does not load game code."""
    abis = set()
    candidates = set()
    markers = set()
    with ZipFile(apk) as archive:
        for entry in archive.infolist():
            parts = entry.filename.split("/")
            if len(parts) != 3 or parts[0] != "lib" or parts[1] not in SUPPORTED_ABIS:
                continue
            abi, library = parts[1:]
            if not library.endswith(".so"):
                continue
            abis.add(abi)
            family = ENGINE_LIBRARIES.get(library)
            if family:
                candidates.add(family)
                markers.add(entry.filename)
    engine = next(iter(candidates)) if len(candidates) == 1 else None
    result = {
        "engine": engine,
        "candidates": sorted(candidates),
        "abis": sorted(abis),
        "markers": sorted(markers),
    }
    return result
