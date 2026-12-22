# ActronAir Neo

Domain language for controlling and observing ActronAir Neo ducted air conditioning systems.

## Language

**Master**:
The main wall controller and indoor/outdoor HVAC unit that owns system power, climate mode, fan speed, and primary temperature setpoints.
_Avoid_: Main unit, primary controller, head unit

**Zone**:
An individually conditioned room or area served by a damper (and optionally a room sensor) that can be enabled or disabled and, when zone temperature control is enabled, given its own heating and cooling setpoints.
_Avoid_: Room, damper, sub-unit

**Setpoint Variance**:
The device-reported maximum temperature offset allowed between a Zone's setpoint and the Master's setpoint for the same mode; setting a Zone outside this band requires nudging the Master setpoint to maintain the allowed spread.
_Avoid_: Deadband, offset limit, ±2°C band

**Continuous Mode**:
A fan-operating option that keeps the indoor fan running continuously between heating or cooling cycles at the selected fan speed instead of stopping with the compressor.
_Avoid_: Always-on fan, fan hold, continuous fan mode

**After-Hours**:
A timed run-on mode that allows the system to operate outside its normal schedule for a bounded duration measured in minutes.
_Avoid_: Run-on timer, overtime, boost timer
