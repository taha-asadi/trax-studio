"""TRAX first-party Live control surface. No MIDI ports or Max dependency."""


def create_instance(c_instance):
    from .surface import TraxSurface
    return TraxSurface(c_instance)
