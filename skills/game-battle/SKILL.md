---
name: game-battle
description:
  Advance an observed game battle using its native automatic play and verify settlement and stage
  progression through the shared gameplay workflow.
---

# Native battle progression

For advance-battle, first verify the bound identity and the current stage. Use visible tutorial and
main-story prerequisites. Prefer game-provided automatic navigation and combat. Choose preparation
actions only from current evidence. Do not issue repeated combat coordinates, host key mappings or
real-time control loops. If native automatic play cannot be established, report the missing ability.

Populate battle_progress from the current image. active requires visible evidence that native game
logic is performing combat. The runtime handles ordinary battle waiting locally; do not call a
model for each hit. A motionless frame, disappearing enemy, tap acknowledgement or elapsed wait
does not prove victory. A loss or interruption remains a deviation or blocker.

At a visible victory for the previously recorded battle, return the battle_plan disposition with
one to five guarded taps for reaching the next-stage marker. Select the shortest supported sequence.
Set action to null and risk to none. Supply a before and after guard for each tap. Use screen only
with an observed screen key, control with a known target_ref, and control_label with the exact
accessible text of the expected control. Use one target_ref or target_label and include its matching
before guard. A planner-image point is allowed only for the first tap with the current screen key.
Set unused target fields to null. Later taps must resolve an enabled, unique control on a fresh
observation. Each after guard set must identify a transition with at least one new fact. Never invent
screen keys or target references. Set next_stage to null if the exact marker is unknown. If the
evidence cannot support a plan or a visible next-stage marker, report the blocker.

The executor checks and records each tap separately. The evidence judge accepts the entire result
using the original victory and the final next-stage observation. Do not send another plan for a
pending action or issue a separate complete disposition for this sequence.
Do not assume a reward was claimed or repeat an uncertain resource-consuming action. Game resources
are permitted; real payment, external recharge and account deletion remain prohibited.

For settlement, report settlement_result as victory, defeat or unknown from visible evidence.
Only victory followed by a different observed stage can verify advancement. Keep each stage's
identifier consistent across turns; do not alternate translations of the same label.
