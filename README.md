# BSEED curtain controller for Zigbee2MQTT

**Experimental external converter.** Only for the Zigbee model `TS0601` with manufacturer `_TZE204_ettzhnwk`. A matching model name alone is insufficient. This release has passed simulated tests. Its physical travel and end positions still need verification on a supervised installation.

## What it changes

- Reads position from the controller's DP3 report. An outgoing position target cannot mark the cover as having arrived.
- Maps both motor directions to a 0% closed and 100% open scale. Intermediate targets and endpoint requests follow the reported direction.
- Rejects moves when direction is missing or a requested direction change is pending. A second direction change must wait for confirmation. Movement is also blocked when the cached direction disagrees with the latest report observed by this converter. STOP remains available. There are no scheduled motor retries.
- Handles Tuya clock requests separately from movement. Limits clock updates and acknowledges repeated eligible unicast frames.
- Reports stored travel duration in seconds. Calibration, lock and legacy color writes are unsupported.

A reported position is an estimate from the controller. It does not measure a physical gap. This software cannot correct an incorrectly calibrated endpoint. The report cache is in memory. An incorrect direction after a restart or missed report can affect direction mapping. Avoid group control and unattended operation during evaluation.

## Evaluate offline first

Tests use mock Zigbee endpoints, Node.js 24 and pinned development versions of `zigbee-herdsman` (11.2.0) and `zigbee-herdsman-converters` (26.125.0).

```sh
npm ci --ignore-scripts
npm test
```

The test suite checks all 101 position targets in both directions, conflicting commands, delayed reports, clock retries and delivery errors. Zigbee2MQTT supplies the runtime libraries. Other library or firmware versions may behave differently.

## Installing the experimental file

1. Check both device identifiers in Zigbee2MQTT and whether your installed version already supports the device. Review the [upstream instructions for external converters](https://www.zigbee2mqtt.io/advanced/more/external_converters.html) and the [external JavaScript setting](https://www.zigbee2mqtt.io/guide/configuration/all-settings.html#enable-external-js). External code runs inside Zigbee2MQTT. Review the file before trusting it.
2. Keep a backup of your existing definition outside the converter directory. Pause scheduled movement and make sure the physical controls are available. Evaluate one matching controller in an isolated setup. A converter can match every controller with the same fingerprint on a network.
3. Use only [bseed_curtain_custom.js](bseed_curtain_custom.js) as the external converter. In a supported installation it belongs in `external_converters` beside the Zigbee2MQTT configuration file. Avoid two definitions with the same fingerprint. Do not copy the test file into that directory.
4. Verify the loaded definition and inspect fresh reports before considering movement. Keep the path clear and the cover in view. Stop evaluation if physical direction or position disagrees with reports. No automatic movement test is included.

To roll back, remove this external converter, restore your previous file if there was one and reload according to the upstream guide. Verify the active definition and sensor readings before restoring automation. Leave calibration to the device manufacturer's procedure.

The npm manifest is private because it is a local test harness. The release artifact is the external converter on GitHub.

[MIT license](LICENSE)
