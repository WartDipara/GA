import { decode, object, type ContractMap } from '@game-automation/contracts';
import { ErrorCode, FrameworkError } from '@game-automation/contracts/errors';
import type { Fields } from '../utilities/values.js';

type Execute = ContractMap['device-execute-request'];
type Review = ContractMap['gameplay-screen-review'];

/** Approval is pinned to an APK and a complete masked frame, outside the model's control. */
export class ScreenReview {
  readonly masks: Review['masks'];
  readonly frames: Map<string, string[]>;

  constructor(task: Fields, application: Fields) {
    const gameplay = object(application['gameplay'] ?? {});
    const reviews = object(gameplay['screen_reviews'] ?? {});
    const apk = object(task['metadata'] ?? {})['sha256'];
    const configured = typeof apk === 'string' && Object.hasOwn(reviews, apk) ? reviews[apk] : undefined;
    const review = decode('gameplay-screen-review', configured ?? { masks: [], frames: {} });
    this.masks = review.masks;
    this.frames = new Map(Object.entries(review.frames));
  }

  requireFrame(hash: string): void {
    if (!this.frames.has(hash)) throw new FrameworkError(ErrorCode.SCREEN_PRIVACY_UNVERIFIED);
  }

  authorizeAction(request: Execute): void {
    const key = this.actionKey(request.action);
    if (key === null) return;
    const frame = request.reviewed_frame;
    if (!frame || !request.observation_path || !this.frames.get(frame)?.includes(key))
      throw new FrameworkError(ErrorCode.DEVICE_ACTION_UNAPPROVED);
    if (request.action.type === 'credential') {
      const { bounds, credential_field: field } = request.action;
      if (!field || !bounds || !this.masks.some(([left, top, right, bottom]) =>
        left <= bounds[0] && top <= bounds[1] && right >= bounds[2] && bottom >= bounds[3]))
        throw new FrameworkError(ErrorCode.DEVICE_ACTION_UNAPPROVED, 'Credential field is not covered by a privacy mask');
    } else if (this.touchesMask(request.action))
      throw new FrameworkError(ErrorCode.DEVICE_ACTION_UNAPPROVED, 'Action crosses a privacy mask');
  }

  private actionKey(action: Execute['action']): string | null {
    switch (action.type) {
      case 'wait':
      case 'launch':
      case 'return':
        return null;
      case 'back':
        return 'back';
      case 'tap':
        return `tap:${action.x}:${action.y}`;
      case 'long_press':
        return `long_press:${action.x}:${action.y}:${action.duration_ms}`;
      case 'swipe':
        return `swipe:${action.x}:${action.y}:${action.end_x}:${action.end_y}:${action.duration_ms}`;
      case 'credential':
        return `credential:${action.credential_field}:${action.x}:${action.y}`;
    }
  }

  private touchesMask(action: Execute['action']): boolean {
    if (action.type === 'back') return false;
    const { x, y, end_x: endX, end_y: endY } = action;
    if (x === null || y === null) return true;
    const toX = action.type === 'swipe' ? endX : x;
    const toY = action.type === 'swipe' ? endY : y;
    if (toX === null || toY === null) return true;
    return this.masks.some(([left, top, right, bottom]) =>
      Math.min(x, toX) < right && Math.max(x, toX) >= left &&
      Math.min(y, toY) < bottom && Math.max(y, toY) >= top);
  }
}
