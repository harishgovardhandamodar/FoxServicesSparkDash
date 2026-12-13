"""foxDash hub for Home Assistant."""

from __future__ import annotations

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant

from .const import DOMAIN
from .coordinator import FoxDashCoordinator

PLATFORMS = [Platform.SENSOR, Platform.BINARY_SENSOR]

type FoxDashConfigEntry = ConfigEntry[FoxDashCoordinator]


async def async_setup_entry(hass: HomeAssistant, entry: FoxDashConfigEntry) -> bool:
    coordinator = FoxDashCoordinator(
        hass, entry.data["url"], entry.data.get("token") or ""
    )
    await coordinator.async_config_entry_first_refresh()
    entry.runtime_data = coordinator
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: FoxDashConfigEntry) -> bool:
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
