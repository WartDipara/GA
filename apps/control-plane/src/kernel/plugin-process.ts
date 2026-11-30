import { createInterface } from 'node:readline';
import { object, text } from '@game-automation/contracts';
import { ErrorCode, FrameworkError, frameworkError } from '@game-automation/contracts/errors';
import { Peer } from '@game-automation/plugin-sdk/rpc';
import { start, terminate } from '@game-automation/plugin-sdk/process';
import { redact } from '../utilities/redaction.js';
import { canonical, integer, type Fields } from '../utilities/values.js';
import type { Plugin } from './capability-registry.js';

const protocolVersion = '1.0';
const eventBatchFeature = 'event-batches-v1';
const millisecondsPerSecond = 1_000;
const cancellationPollMs = 100;
const pluginMethod = { initialize: 'initialize', health: 'health', invoke: 'invoke' } as const;

interface ProcessOptions {
  signal: AbortSignal;
  timeout: number;
  context(): Fields;
  check(signal: AbortSignal): void;
  inbound(method: string, payload: Fields, signal: AbortSignal): Promise<unknown>;
  observe: (direction: 'in' | 'out', payload: Fields) => Promise<void>;
  stderr(line: string): void;
}

/** Runs one RPC attempt and drains the child before the caller can retry or release the device. */
export class PluginProcess {
  constructor(private readonly application: Fields) {}

  async invoke(plugin: Plugin, capability: string, input: Fields, options: ProcessOptions): Promise<unknown> {
    const { signal: parentSignal, timeout, observe } = options;
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    const inbound = (method: string, payload: Fields) => options.inbound(method, payload, controller.signal);
    const command = plugin.command[0];
    if (!command) throw new FrameworkError(ErrorCode.INVALID_PLUGIN);
    const environment = { ...process.env, PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' };
    const child = await start(command, plugin.command.slice(1), plugin.cwd, environment);
    parentSignal.addEventListener('abort', abort, { once: true });
    if (parentSignal.aborted) controller.abort();
    const peer = new Peer(child.stdout, child.stdin, inbound, observe, false, false);
    const lines = createInterface({ input: child.stderr });
    const stderr = (async () => {
      for await (const value of lines) {
        const line: unknown = value;
        options.stderr(text(line));
      }
    })();
    const execute = async (): Promise<unknown> => {
      const handshake = integer(this.application['call_timeout_seconds']) * millisecondsPerSecond;
      const initialized = object(
        await peer.request(
          pluginMethod.initialize,
          { protocol_version: protocolVersion, features: [eventBatchFeature] },
          handshake, controller.signal,
        ),
      );
      if (
        initialized['protocol_version'] !== protocolVersion ||
        initialized['version'] !== plugin.version ||
        canonical(initialized['capabilities']) !== canonical(plugin.capabilities)
      )
        throw new FrameworkError(ErrorCode.PLUGIN_INCOMPATIBLE);
      if (canonical(await peer.request(pluginMethod.health, {}, handshake, controller.signal)) !== canonical({ ok: true }))
        throw new FrameworkError(ErrorCode.PLUGIN_UNHEALTHY);
      const context = options.context();
      options.check(controller.signal);
      const request = { capability, input: redact(input), context };
      return peer.request(pluginMethod.invoke, request, timeout * millisecondsPerSecond, controller.signal);
    };
    let interval: NodeJS.Timeout | undefined;
    let deadline: NodeJS.Timeout | undefined;
    const cancelled = new Promise<never>((_resolve, reject) => {
      interval = setInterval(() => {
        try {
          options.check(controller.signal);
        } catch (error) {
          reject(frameworkError(error));
        }
      }, cancellationPollMs);
      if (timeout > 0)
        deadline = setTimeout(
          () =>
            reject(new FrameworkError(ErrorCode.TIMEOUT, 'Plugin call deadline exceeded', true)),
          timeout * millisecondsPerSecond,
        );
    });
    const invocation = execute();
    const completed = invocation.then((value) => {
      const result = { completed: true, value };
      return result;
    });
    const diagnosticsEnded = stderr.then(() => {
      const result = { completed: false, value: null };
      return result;
    });
    try {
      const result = await Promise.race([completed, diagnosticsEnded, cancelled]);
      if (result.completed) return result.value;
      return await Promise.race([invocation, cancelled]);
    } finally {
      clearInterval(interval);
      clearTimeout(deadline);
      controller.abort();
      parentSignal.removeEventListener('abort', abort);
      lines.close();
      // Close the peer first so the child can't get another action acknowledged during shutdown.
      try {
        await peer.close();
      } finally {
        try {
          await terminate(child);
        } finally {
          await Promise.allSettled([invocation, stderr]);
        }
      }
    }
  }
}
