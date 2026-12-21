---
failure: Agent shells could not open the host KVM device, preventing Android emulators from using hardware acceleration.
date: 2026-12-20
fix_commits: []
cause_status: confirmed
---

# Agent shells could not open host KVM

## What was seen

Android emulator workers launched through Concierge's agent isolation could not access
`/dev/kvm`, although the host device was available and supported KVM. Ordinary commands still
needed to start on machines where that device is absent.

## Cause

Bubblewrap's minimal `/dev` replaces the host device tree at the agent image boundary. Private
code checks create additional `/dev` trees, so passing the device only at the first boundary
would lose access again inside those checks. Host evidence confirmed a disposable owned unit
could open `/dev/kvm` and receive a valid `KVM_GET_API_VERSION`; the agent's device tree omitted it.

## Fix

Every agent-created device tree explicitly tries to bind only `/dev/kvm` with bubblewrap's
device-aware optional bind. A missing host device is ignored. The ledger image continues to use
its independent inaccessible-device bind, with no wider host `/dev` exposure.

## Acceptance scenario

- **Seed:** A Linux host with bubblewrap and systemd inaccessible devices; run the scratch test
  both on a host with KVM and on one without `/dev/kvm`.
- **Action:** Launch the agent image boundary and nested private-code boundary; on the KVM host,
  run the no-byte open plus `KVM_GET_API_VERSION` check from a disposable owned unit.
- **Expected:** On KVM hosts, `/dev/kvm` opens and the ioctl succeeds through every agent device
  boundary. On hosts without KVM, ordinary commands start. In both cases the ledger image open
  remains denied.
- **Replayable offline:** yes for owned scratch image and missing-device controls; host KVM ioctl
  requires the host KVM device and is not emulated.
