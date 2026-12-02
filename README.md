# Asius browser flasher

Based on [commaai/flash](https://github.com/commaai/flash), with the upstream wizard layout.

`https://flash.asius.ai` installs VamOS with WebUSB.
Release and recovery behavior is described below and in the [VamOS documentation](https://github.com/asiusai/vamos).

The app verifies openpilot's signed VamOS reference at `https://dist.asius.ai/openpilot/vamos.json`.
It then selects the signed UFS factory manifest for that release.
R2 stores content-addressed image blocks and the openpilot source payload.

## Deployment

Cloudflare Pages builds `master` directly from `asiusai/flash` and serves `flash.asius.ai`.
The pipeline installs frozen dependencies, checks types, runs tests and builds the production bundle.
GitHub Actions does not build or deploy this web application.

## Development

Run these commands in this repository:

```sh
bun install --frozen-lockfile
bun run dev
bun run test
bun run build
bun run security:check
```

In the Asius monorepo, Flash is a Bun workspace. Install from the monorepo root and use its lock file.
Run Flash commands with `bun run --cwd flash <script>` from that root.
Keep shared dependency versions aligned with the other workspaces.
This repository's lock file supports standalone public checkouts. Regenerate it in a standalone checkout after dependency changes.
Use frozen installs and check both dependency trees before publishing.

The development server proxies R2 downloads through `/__updates`.
Production uses R2 directly.
Development-only environment overrides cannot replace production manifests or signing keys.

## Hardware tests

Use a desktop Chromium browser with a display.
For local write tests, build first and use `bun run start`. Do not use a live-reload server.
Set `FLASH_STATIC_DIR` to an immutable build directory to test local assets at the production origin.
This retains real release downloads, CORS, and signature checks.
Set `FLASH_BOOT_MANIFEST` to test a signed candidate recipe through the production bundle.
Select the intended Dragon in the browser's USB chooser.
Only UFS modules are supported.

This diagnostic reads storage identity without erasing or programming storage:

```sh
FLASH_MANIFEST_URL=https://dist.asius.ai/vamos/releases/18.9/flash-ufs.json \
  bun run device-identify
```

Set `FLASH_VERIFY_SHA256` to verify the first storage sector against a known digest.

This test erases the selected device and installs the selected factory image:

```sh
FLASH_URL=https://flash.asius.ai FLASH_CHOICE=openpilot \
  bun run device-smoke
```

Use `FLASH_CHOICE=base` for VamOS alone.
The test records download, write, verification, and total flash times in its console output.
Verify Linux startup separately after the browser completes.
VamOS flashing replaces the OS and userdata, with or without openpilot. It preserves the dedicated identity partition.
Openpilot is optional so users can install another fork. Its source builds on the device during the first startup.
Manifest version 3 excludes identity storage from all normal erase and write operations.
The flasher initializes the reserved range only when a valid old GPT has no identity partition.
A blank GPT can mean an interrupted flash, so it never permits identity erasure.

## Optional U-Boot installation

The three flash options persist in localStorage. VamOS and openpilot default to on; U-Boot defaults to off.
Disable VamOS to flash U-Boot alone. This preserves UFS and excludes openpilot, which requires the VamOS factory image.
The browser saves a verified 32 MiB NOR backup in IndexedDB before changing U-Boot.

The timer starts after USB selection and includes programmer startup, backups, downloads, writes, verification, and reset.
It stops at success or failure. Completion does not measure Linux startup.
The compact statistics row shows total time, download speed, write speed, and the USB connection.
Both speeds are averages. Write time includes acknowledgements, but excludes downloads and readback verification.
Cached downloads can be faster. Downloads overlap USB writes.
USB 2 or USB 3 comes from the active bulk endpoint packet sizes, not the device's USB capability version.

Signed firmware recipes accept known boot-chain revisions only.
The browser reconstructs retained firmware from the connected board.
Public templates contain U-Boot and image headers, with device firmware ranges zeroed.
XBL changes, and two DEVCFG sectors change. XBL's original trailing bytes and every other NOR byte remain unchanged.
The DEVCFG edits set `hyp_secure_mor_enabled` to zero and replace one segment digest. Each recipe signs the exact bytes and the result hash.
This stops the hypervisor's memory clear and hard reset, which repeated the firmware on every supply cycle.
A board that already has either change receives only the missing one.
The recipe also completes another VamOS U-Boot build and an interrupted installation: the device firmware ranges stay in place, and the signed result hash decides.
VamOS installs the same recipe by itself after an OS update.
This does not install a different Radxa boot-firmware baseline.

`vamos/tools/build/package_uboot.py` generates recipes from private reference NOR backups and a built U-Boot core.
Production deployment runs from the Asius monorepo after its submodule pin changes.

Sign `uboot.json` with the OS release key before publishing it under `bootloader/` on R2.
Never publish the reference backups.
Set `UBOOT_REFERENCE_DIR` when running tests to check private firmware fixtures against the CLI-generated output.

For an attended maintenance test, set `FLASH_CHOICE=bootloader` before running `device-smoke`.
For a full installation with U-Boot, set `FLASH_UBOOT=1`.
