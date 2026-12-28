import { Hand, Lock, LockOpen } from 'lucide-react';
import { cn } from '../lib/utils';
import { Button } from './ui/button';

/** Lock, unlock and knock controls, floating over the office floor. */
export function RoomLockBar({
  mode,
  roomName,
  memberNames,
  waitingFor,
  disabledReason,
  knockWaiting,
  onLock,
  onUnlock,
  onKnock,
}: {
  mode: 'unlocked' | 'locked' | 'outside';
  roomName: string;
  memberNames: string[];
  /** Whose audio isn't confirmed private yet; until empty we don't claim "locked". */
  waitingFor: string[];
  disabledReason: string | null;
  knockWaiting: boolean;
  onLock: () => void;
  onUnlock: () => void;
  onKnock: () => void;
}) {
  const pending = mode === 'locked' && waitingFor.length > 0;
  const detail =
    pending
      ? `Not private yet: waiting for ${waitingFor.join(', ')}`
      : mode === 'locked'
      ? `${memberNames.join(', ')} · Chat is visible to the whole office`
      : mode === 'unlocked'
      ? disabledReason
      : null;
  return (
    <div
      role="group"
      aria-label={`${roomName} lock`}
      className="absolute left-1/2 top-16 z-20 flex w-max max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-3 rounded-2xl border bg-popover px-4 py-2.5 text-popover-foreground shadow-lg md:bottom-6 md:top-auto md:max-w-md"
    >
      {mode === 'unlocked' || pending ? (
        <LockOpen className="size-4 shrink-0 text-muted-foreground" />
      ) : (
        <Lock className="size-4 shrink-0 text-amber-500" />
      )}
      <div className="min-w-0">
        <p className="truncate text-sm font-medium">
          {mode === 'unlocked' ? roomName : pending ? `Locking ${roomName}…` : `${roomName} is locked`}
        </p>
        {detail && <p
            aria-live="polite"
            className={cn('text-xs leading-relaxed', pending ? 'font-medium text-destructive' : 'text-muted-foreground')}
          >
            {detail}</p>}
      </div>
      {mode === 'unlocked' && (
        <Button size="sm" onClick={onLock} disabled={disabledReason !== null}>
          Lock
        </Button>
      )}
      {mode === 'locked' && (
        <Button size="sm" variant="secondary" onClick={onUnlock}>
          Unlock
        </Button>
      )}
      {mode === 'outside' && (
        <Button size="sm" onClick={onKnock} disabled={knockWaiting}>
          <Hand className="mr-1.5 size-4" />
          {knockWaiting ? 'Knocked' : 'Knock'}
        </Button>
      )}
    </div>
  );
}
