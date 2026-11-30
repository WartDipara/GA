import { decode, object, text, type ContractMap } from '@game-automation/contracts';
import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import { strings, type Fields } from '../utilities/values.js';

export const Capability = {
  DeviceInstall: 'device.install',
  DeviceUninstall: 'device.uninstall',
  DeviceExecute: 'device.execute',
  DeviceLifecycle: 'device.lifecycle',
  EmulatorSession: 'emulator.session',
  EmulatorActivate: 'emulator.activate',
  AiDecide: 'ai.decide',
} as const;

export const capabilityContracts: Record<string, [keyof ContractMap, keyof ContractMap]> = {
  'credential.prepare': ['credential-prepare-request', 'credential-prepare-result'],
  'planner.image': ['planner-image-request', 'planner-image-result'],
  [Capability.AiDecide]: ['ai-decide-request', 'ai-decide-result'],
  'task.intake': ['intake-request', 'intake-result'],
  'apk.prepare': ['apk-prepare-request', 'apk-metadata'],
  'apk.plan': ['apk-plan-request', 'apk-download-plan'],
  'apk.preflight': ['apk-preflight-request', 'apk-preflight-result'],
  'emulator.discover': ['emulator-discovery-request', 'emulator-discovery-result'],
  [Capability.EmulatorSession]: ['emulator-session-request', 'emulator-session-result'],
  [Capability.EmulatorActivate]: ['emulator-activate-request', 'emulator-activate-result'],
  'device.inspect': ['device-inspect-request', 'device-inspect-result'],
  [Capability.DeviceInstall]: ['device-install-request', 'device-install-result'],
  [Capability.DeviceUninstall]: ['device-uninstall-request', 'device-uninstall-result'],
  'device.observe': ['device-observe-request', 'device-observe-result'],
  'device.runtime': ['device-runtime-request', 'device-runtime-result'],
  'device.capture': ['device-capture-request', 'device-capture-result'],
  [Capability.DeviceExecute]: ['device-execute-request', 'device-execute-result'],
  'device.logs': ['device-logs-request', 'device-logs-result'],
  [Capability.DeviceLifecycle]: ['device-lifecycle-request', 'device-lifecycle-result'],
  'perception.analyze': ['perception-request', 'perception-result'],
  'perception.locate': ['perception-locate-request', 'perception-locate-result'],
  'perception.viewport': ['perception-viewport-request', 'perception-viewport-result'],
};
export type Plugin = ContractMap['plugin'] & { cwd: string };
export type CallOptions = {
  parent: string | null;
  timeout: number | null;
  ancestry: string[];
  span: string | null;
  action: string | null;
  signal: AbortSignal;
};

/** Resolves a single provider from the run's pinned plugin configuration. */
export class CapabilityRegistry {
  private readonly providers = new Map<string, Plugin>();

  static configuration(manifest: Fields): Fields {
    const providers: Fields = {};
    for (const value of Object.values(object(manifest['plugins']))) {
      const plugin = object(value);
      for (const capability of strings(plugin['capabilities'])) {
        if (providers[capability]) throw new FrameworkError(ErrorCode.AMBIGUOUS_CAPABILITY);
        providers[capability] = { ...plugin };
      }
    }
    const configuration = { application: manifest['application'], providers };
    return configuration;
  }

  constructor(providers: unknown) {
    for (const [capability, value] of Object.entries(object(providers))) {
      const manifest = object(value);
      const cwd = manifest['cwd'];
      delete manifest['cwd'];
      delete manifest['runtime'];
      const plugin = { ...decode('plugin', manifest), cwd: text(cwd) };
      this.providers.set(capability, plugin);
    }
  }


  has(capability: string): boolean {
    return this.providers.has(capability);
  }

  resolve(capability: string): Plugin {
    const plugin = this.providers.get(capability);
    if (!plugin)
      throw new FrameworkError(
        ErrorCode.MISSING_CAPABILITY,
        `Required capability unavailable: ${capability}`,
      );
    for (const dependency of plugin.required_capabilities) {
      if (!this.providers.has(dependency))
        throw new FrameworkError(
          ErrorCode.MISSING_CAPABILITY,
          `${plugin.name} requires ${dependency}`,
        );
    }
    return plugin;
  }

}
