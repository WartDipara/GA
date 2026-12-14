import { packageWorkspace } from '../kernel/package-identity.js';
import { eq, or } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { text } from '@game-automation/contracts';
import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import { integer, uid, type Fields } from '../utilities/values.js';
import type { Store } from './store.js';
import { deviceBindings } from './tables.js';

type DeviceBinding = typeof deviceBindings.$inferSelect;

/** Owns reservation queries and handoff policy inside the Store command transaction. */
export class DeviceReservations {
  constructor(private readonly store: Store, private readonly orm: NodeSQLiteDatabase) {}

  reservedApk(instanceId: string): string | undefined {
    return this.orm
      .select({ key: deviceBindings.apk_key })
      .from(deviceBindings)
      .where(eq(deviceBindings.instance_id, instanceId))
      .get()?.key;
  }

  deviceReservation(instance: string, index: number, apkKey: string | null): {
    existing: DeviceBinding | undefined;
    conflicts: DeviceBinding[];
    transferable: DeviceBinding[];
  } {
    const sameInstance = eq(deviceBindings.instance_id, instance);
    const rows = this.orm
      .select()
      .from(deviceBindings)
      .where(apkKey === null ? sameInstance : or(sameInstance, eq(deviceBindings.apk_key, apkKey)))
      .all();
    const existing = rows.find((row) =>
      row.instance_id === instance && row.apk_key === apkKey && row.instance_index === index,
    );
    const conflicts: DeviceBinding[] = [];
    const transferable: DeviceBinding[] = [];
    for (const row of rows) {
      if (row === existing) continue;
      const owner = this.deviceReservationOwner(row);
      if (row.apk_key === apkKey || owner.owner_status === 'running' ||
          this.store.run(row.run_id)['status'] === 'running') conflicts.push(row);
      else transferable.push(row);
    }
    const result = { existing, conflicts, transferable };
    return result;
  }

  assertDeviceWorkspaceAttached(sourceRun: string, apkKey: string): void {
    const detached = this.store.events(sourceRun, {
      kinds: ['device.workspace.detached'],
      reference: { field: 'workspace', value: apkKey },
      limit: 1,
    });
    if (detached.length) throw new FrameworkError(ErrorCode.DEVICE_RECONCILIATION_DETACHED);
  }

  deviceReservationOwner(binding: DeviceBinding) {
    const reservation = this.store.run(binding.run_id);
    const taskId = text(reservation['task_id']);
    const workflowId = this.store.input(binding.run_id)['workflow_run'];
    const candidate = typeof workflowId === 'string' ? this.store.run(workflowId) : null;
    const owner = candidate?.['task_id'] === taskId && candidate['mode'] === 'workflow'
      ? candidate : reservation;
    const result = {
      instance_index: binding.instance_index,
      reservation_run: binding.run_id,
      task_id: taskId,
      owner_run: text(owner['id']),
      owner_status: text(owner['status']),
    };
    return result;
  }

  deviceReservationError(index: number, owners: ReturnType<DeviceReservations['deviceReservationOwner']>[]) {
    const details = owners.map((owner) => {
      const resume = owner.owner_status === 'blocked'
        ? `\nResume the owner: uv run --locked game-auto resume ${owner.owner_run}` : '';
      return `MuMu instance ${owner.instance_index} is reserved by task ${owner.task_id}` +
        ` (run ${owner.owner_run}, ${owner.owner_status}).${resume}` +
        `\nPreview release: uv run --locked game-auto release-device ${owner.reservation_run}`;
    });
    return new FrameworkError(
      ErrorCode.DEVICE_BINDING_CONFLICT,
      `Cannot use MuMu instance ${index}. ${details.join('\n')}`,
    );
  }

  reserve(runId: string, params: Fields): void {
    const instance = text(params['instance_id']);
    const apkKey = text(params['apk_key']);
    const index = integer(params['instance_index']);
    const task = this.store.input(runId);
    const run = this.store.run(runId);
    const sourceRun = text(task['source_run']);
    if (run['cancel_requested']) throw new FrameworkError(ErrorCode.CANCELLED);
    if (run['status'] !== 'running' ||
        !['device_preparation', 'gameplay'].includes(text(task['kind'])) ||
        apkKey !== packageWorkspace(task) || index !== task['instance_index'])
      throw new FrameworkError(ErrorCode.CAPABILITY_DENIED);
    this.assertDeviceWorkspaceAttached(sourceRun, apkKey);
    const { existing, conflicts, transferable } = this.deviceReservation(instance, index, apkKey);
    if (conflicts.length) {
      const owners = conflicts.map((binding) => this.deviceReservationOwner(binding));
      throw this.deviceReservationError(index, owners);
    }
    if (existing) {
      if (existing.run_id !== runId)
        this.store.event(runId, 'device.reservation.reused', {
          instance_id: instance,
          reservation_run: existing.run_id,
        });
      return;
    }
    for (const binding of transferable) {
      const priorTask = this.store.input(binding.run_id);
      if (task['kind'] === 'device_preparation' && task['adopt_existing'] !== true &&
          params['installed_target'] !== false && priorTask['target'] === task['target'])
        throw new FrameworkError(
          ErrorCode.DEVICE_PACKAGE_CONFLICT,
          `The previous task's package is installed on MuMu instance ${index}. ` +
          `Use --adopt-existing for a matching APK or explicitly release the reservation before a clean installation.\n` +
          `Preview release: uv run --locked game-auto release-device ${binding.run_id}`,
        );
    }
    const binding = {
      instance_id: instance,
      apk_key: apkKey,
      instance_index: index,
      run_id: runId,
    };
    for (const prior of transferable) {
      const unresolved = this.relinquishDevice(prior, runId);
      const transfer = {
        reservation_run: prior.run_id,
        new_run: runId,
        instance_index: index,
        unresolved_actions: unresolved,
      };
      this.store.event(prior.run_id, 'device.reservation.transferred', transfer);
      this.store.event(runId, 'device.reservation.received', transfer);
    }
    this.orm.insert(deviceBindings).values(binding).run();
    this.store.event(runId, 'device.reserved', {
      instance_id: instance,
      instance_index: index,
      apk_key: apkKey,
    });
  }

  private relinquishDevice(binding: DeviceBinding, recipient: string | null) {
    const unresolved = this.store.actionRecords.unresolvedForWorkspace(binding.instance_id, binding.apk_key);
    if (unresolved.length) {
      // Later observations may belong to a different workspace, so they cannot settle these actions.
      const sourceRun = text(this.store.input(binding.run_id)['source_run']);
      const detached = {
        workspace_key: binding.apk_key,
        instance_index: binding.instance_index,
        reservation_run: binding.run_id,
        recipient_run: recipient,
        unresolved_actions: unresolved,
      };
      this.store.event(sourceRun, 'device.workspace.detached', detached);
    }
    this.orm.delete(deviceBindings).where(eq(deviceBindings.run_id, binding.run_id)).run();
    return unresolved;
  }

  release(runId: string, apply: boolean): Fields {
    this.store.checkCleanup();
    if (this.store.workflows.hasRunning()) throw new FrameworkError(ErrorCode.RUN_BUSY);
    const binding = this.orm
      .select()
      .from(deviceBindings)
      .where(eq(deviceBindings.run_id, runId))
      .get();
    if (!binding) throw new FrameworkError(ErrorCode.NOT_FOUND, 'Reservation not found');
    const unresolved = apply
      ? this.relinquishDevice(binding, null)
      : this.store.actionRecords.unresolvedForWorkspace(binding.instance_id, binding.apk_key);
    const result = {
      reservation: binding,
      released: apply,
      unresolved_actions: unresolved,
      application_data_changed: false,
      historical_outcomes_changed: false,
    };
    if (apply) {
      this.store.event(runId, 'device.reservation.released', result);
      const state = this.store.events(runId, { kinds: ['run.state'], limit: 1 }).at(-1);
      this.store.event(runId, 'report.requested', {
        request_id: uid('report'),
        state_event_id: state?.event_id ?? null,
        business_status: this.store.run(runId)['status'],
      });
    }
    return result;
  }
}
