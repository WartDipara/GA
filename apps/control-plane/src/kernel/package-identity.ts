import { text } from '@game-automation/contracts';
import { integer, type Fields } from '../utilities/values.js';

/** A workspace owns one immutable APK, including its outstanding actions across publications. */
export function packageWorkspace(input: Fields): string {
  return `${text(input['source_run'])}:${integer(input['apk_index'])}`;
}
