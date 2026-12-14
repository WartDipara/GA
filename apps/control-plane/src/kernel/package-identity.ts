import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import { object, text } from '@game-automation/contracts';
import { integer, type Fields } from '../utilities/values.js';

/** A workspace owns one immutable APK, including its outstanding actions across publications. */
export function packageWorkspace(input: Fields): string {
  return `${text(input['source_run'])}:${integer(input['apk_index'])}`;
}

/** Gameplay must use the same bytes and reservation as its preparation, even for direct APKs. */
export function confirmPreparation(prepared: Fields, input: Fields): void {
  const identity = ['artifact_id', 'source_run', 'apk_index', 'instance_index', 'target'];
  if (identity.some((field) => prepared[field] !== input[field]) ||
      object(prepared['metadata'])['sha256'] !== object(input['metadata'])['sha256'])
    throw new FrameworkError(ErrorCode.INVALID_CONTRACT, 'Prepared APK binding differs');
}
