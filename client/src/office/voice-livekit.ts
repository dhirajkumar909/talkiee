import { ConnectionState, Room, RoomEvent, RemoteTrack, Track } from 'livekit-client';
import { HEARING_RANGE, FULL_VOLUME_RANGE, volumeForDistance } from './layout';
import { parseLockMessage, type LockMessage } from './roomLock';

const LOCK_TOPIC = 'room-lock';

/**
 * Proximity audio on top of a LiveKit SFU. Each client publishes its mic once;
 * the server forwards streams. We keep talkiee's spatial model by only
 * *subscribing* to participants within hearing range (our audioDistance already
 * encodes room isolation) and setting per-participant volume by distance. This
 * scales to large offices because you only ever pull a few nearby streams.
 */
export class LiveKitVoice {
  readonly room: Room;
  private muted = true;
  private deafened = false;
  private connected = false;
  private destroyed = false;
  /** Peers this user has muted just for themselves (by userId / identity). */
  private mutedPeers = new Set<string>();
  // Per-office proximity radii (pixels); default to the global constants.
  private hearingRange = HEARING_RANGE;
  private fullRange = FULL_VOLUME_RANGE;
  /** One <audio> element per remote participant we're subscribed to. */
  private audioEls = new Map<string, HTMLAudioElement>();

  onConnectedChange?: (audiblePeerIds: string[]) => void;
  /** Fired when the browser blocks audio autoplay until a user gesture. */
  onAudioBlocked?: (blocked: boolean) => void;
  
  onScreenShareSubscribed?: (identity: string, track: RemoteTrack) => void;
  onScreenShareUnsubscribed?: (identity: string) => void;

  /** `from` is the identity LiveKit stamped on the message, so it can't be forged. */
  onLockMessage?: (from: string, msg: LockMessage) => void;
  onPeerGone?: (userId: string) => void;
  /**
   * 'resuming' = the server can't take permission changes for a moment;
   * 'lost' = we dropped out of the room and lost our place in it.
   */
  onConnectionChange?: (state: 'connected' | 'resuming' | 'lost') => void;

  constructor() {
    this.room = new Room({ adaptiveStream: false, dynacast: false });

    this.room
      .on(RoomEvent.TrackSubscribed, (track, _pub, p) => {
        if (track.kind === Track.Kind.Audio) {
          this.attachAudio(p.identity, track);
        } else if (track.source === Track.Source.ScreenShare) {
          this.onScreenShareSubscribed?.(p.identity, track);
        }
        this.onAudioBlocked?.(!this.room.canPlaybackAudio);
        this.emitAudible();
      })
      .on(RoomEvent.TrackUnsubscribed, (track, _pub, p) => {
        if (track.kind === Track.Kind.Audio) {
          this.detachAudio(p.identity, track);
        } else if (track.source === Track.Source.ScreenShare) {
          this.onScreenShareUnsubscribed?.(p.identity);
        }
        this.emitAudible();
      })
      .on(RoomEvent.ParticipantDisconnected, (p) => {
        this.removeAudioEl(p.identity);
        this.onScreenShareUnsubscribed?.(p.identity);
        this.emitAudible();
        this.onPeerGone?.(p.identity);
      })
      .on(RoomEvent.DataReceived, (data, p, _kind, topic, _encryption, identity) => {
        const from = p?.identity ?? identity;
        if (topic !== LOCK_TOPIC || !from) return;
        const msg = parseLockMessage(data);
        if (msg) this.onLockMessage?.(from, msg);
      })
      .on(RoomEvent.SignalReconnecting, () => this.emitConnection('resuming'))
      .on(RoomEvent.Reconnecting, () => this.emitConnection('lost'))
      .on(RoomEvent.Disconnected, () => this.emitConnection('lost'))
      .on(RoomEvent.Reconnected, () => this.emitConnection('connected'))
      .on(RoomEvent.AudioPlaybackStatusChanged, () => {
        this.onAudioBlocked?.(!this.room.canPlaybackAudio);
      });
  }

  /** Attach a remote audio track to a hidden <audio> element so it plays. */
  private attachAudio(identity: string, track: RemoteTrack) {
    let el = this.audioEls.get(identity);
    if (!el) {
      el = document.createElement('audio');
      el.autoplay = true;
      el.style.display = 'none';
      document.body.appendChild(el);
      this.audioEls.set(identity, el);
    }
    if (this.deafened) el.volume = 0;
    track.attach(el);
    void el.play().catch(() => {
      this.onAudioBlocked?.(true); // surface the "click to enable sound" button
    });
  }

  private detachAudio(identity: string, track: RemoteTrack) {
    track.detach();
    this.removeAudioEl(identity);
  }

  private removeAudioEl(identity: string) {
    const el = this.audioEls.get(identity);
    if (el) {
      el.srcObject = null;
      el.remove();
      this.audioEls.delete(identity);
    }
  }

  async connect(url: string, token: string) {
    // autoSubscribe:false — proximity decides what we actually pull.
    await this.room.connect(url, token, { autoSubscribe: false });
    this.connected = true;
    this.emitConnection('connected');
    // Best-effort: may be blocked until a user gesture (handled by resumeAudio).
    void this.room.startAudio().catch(() => {});
  }

  /** Request + publish the microphone. Returns false if denied/unavailable. */
  async enableMic(): Promise<boolean> {
    try {
      await this.room.localParticipant.setMicrophoneEnabled(true);
      this.muted = false;
      return true;
    } catch (err) {
      console.warn('Microphone unavailable:', err);
      return false;
    }
  }

  async setMuted(muted: boolean) {
    this.muted = muted;
    if (this.connected) {
      try {
        await this.room.localParticipant.setMicrophoneEnabled(!muted);
      } catch (err) {
        console.warn('Could not toggle mic:', err);
      }
    }
  }

  isMuted() {
    return this.muted;
  }

  async setScreenShareEnabled(enabled: boolean) {
    if (this.connected) {
      try {
        await this.room.localParticipant.setScreenShareEnabled(enabled);
        return true;
      } catch (err) {
        console.warn('Could not toggle screen share:', err);
        return false;
      }
    }
    return false;
  }

  /** Deafen: silence every remote participant (the next proximity tick keeps it at 0). */
  setDeafened(deafened: boolean) {
    this.deafened = deafened;
    if (deafened) for (const el of this.audioEls.values()) el.volume = 0;
  }

  /** Set this office's proximity radii (pixels). Takes effect on the next tick. */
  setRanges(hearing: number, full: number) {
    this.hearingRange = hearing;
    this.fullRange = full;
  }

  /** Replace the set of locally-muted peers; takes effect on the next proximity tick. */
  setMutedPeers(ids: Set<string>) {
    this.mutedPeers = ids;
    for (const [id, el] of this.audioEls) if (ids.has(id)) el.volume = 0;
  }

  /** Must be called from a user gesture if the browser blocked audio. */
  async resumeAudio() {
    try {
      await this.room.startAudio();
    } catch {
      /* ignored */
    }
    // Also (re)start our own elements, which the same gesture now unblocks.
    for (const el of this.audioEls.values()) void el.play().catch(() => {});
  }

  /**
   * Reconcile subscriptions + volume with proximity. `distances` maps each
   * other player's id (= LiveKit identity) to their effective audio distance.
   */
  updateProximity(distances: Map<string, number>) {
    if (!this.connected) return;
    for (const participant of this.room.remoteParticipants.values()) {
      const dist = distances.get(participant.identity);
      const within = dist !== undefined && dist <= this.hearingRange;
      for (const pub of participant.trackPublications.values()) {
        if (pub.kind === Track.Kind.Audio || pub.source === Track.Source.ScreenShare) {
          if (pub.isSubscribed !== within) pub.setSubscribed(within);
        }
      }
      if (within) {
        const el = this.audioEls.get(participant.identity);
        const silenced = this.deafened || this.mutedPeers.has(participant.identity);
        if (el) el.volume = silenced ? 0 : this.volumeForDistance(dist!);
      }
    }
  }

  private emitConnection(state: 'connected' | 'resuming' | 'lost') {
    if (!this.destroyed) this.onConnectionChange?.(state);
  }

  /** Whether this person is in the voice room (required to be on a lock's list). */
  hasPeer(userId: string) {
    return this.room.remoteParticipants.has(userId);
  }

  /** Whether the server can act on a permission change right now. */
  get online() {
    return this.connected && this.room.state === ConnectionState.Connected;
  }

  async sendLock(msg: LockMessage, to?: string[]) {
    if (!this.connected) return;
    try {
      await this.room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(msg)), {
        reliable: true,
        topic: LOCK_TOPIC,
        destinationIdentities: to,
      });
    } catch (err) {
      console.warn('Could not send room lock message:', err);
    }
  }

  /**
   * Restrict who may receive our mic and screen share (null = everyone). The
   * LiveKit server enforces this, so a modified client can't get around it.
   */
  allowOnly(ids: string[] | null) {
    this.room.localParticipant.setTrackSubscriptionPermissions(
      ids === null,
      (ids ?? []).map((participantIdentity) => ({ participantIdentity, allowAll: true })),
    );
  }

  private volumeForDistance(dist: number) {
    return volumeForDistance(dist, this.fullRange, this.hearingRange);
  }

  private emitAudible() {
    const ids: string[] = [];
    for (const p of this.room.remoteParticipants.values()) {
      for (const pub of p.audioTrackPublications.values()) {
        if (pub.isSubscribed) {
          ids.push(p.identity);
          break;
        }
      }
    }
    this.onConnectedChange?.(ids);
  }

  async destroy() {
    this.destroyed = true;
    this.connected = false;
    for (const id of [...this.audioEls.keys()]) this.removeAudioEl(id);
    await this.room.disconnect();
  }
}
