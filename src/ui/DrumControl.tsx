import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { ProducerIntent, Session } from '../contracts';
import {
  applyDrumEntry,
  describeDrumEntry,
  drumEntryOptions,
  drumGroup,
  type DrumGroup,
} from '../engine/drums';

export interface DrumControlProps {
  session: Session;
  intent: ProducerIntent;
  /** Tracks the producer explicitly confirmed as kick-free drum parts (Drum Rack or trigger-like names). */
  confirmedTrackIds: string[];
  disabled: boolean;
  onConfirmedChange: (ids: string[]) => void;
  onIntentChange: (next: ProducerIntent) => void;
}
const list = (names: string[]) =>
  names.length <= 1
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
const bar = (beat: number) => beat / 4 + 1;

/**
 * Producer-facing "Drums (kick excluded)" control. It only chooses existing per-track
 * layer-entry variations for separately identified hat/percussion tracks in the source.
 * Kick, trigger tracks, mixed drum racks and unknown roles are never grouped silently.
 */
export function DrumControl(props: DrumControlProps) {
  const { session, intent, confirmedTrackIds, disabled } = props;
  const [change, setChange] = useState(false);
  let group: DrumGroup;
  let description: ReturnType<typeof describeDrumEntry>;
  try {
    group = drumGroup(session, intent, confirmedTrackIds);
    description = describeDrumEntry(session, intent, group);
  } catch {
    // A transiently invalid setup (for example an emptied field) must never blank the screen.
    return (
      <section className="drum-control" aria-label="Drum entry options">
        <p className="field-label">Drums (kick excluded)</p>
        <p className="quiet">Finish the source and destination fields to set the drum entry.</p>
      </section>
    );
  }
  const options = drumEntryOptions(intent);
  const members = group.members;
  const affected = new Set(description.affectedTrackIds);
  const memberAffected =
    description.mode === 'keep' ? members.map((m) => m.trackId) : description.affectedTrackIds;
  const setEntry = (mode: 'keep' | 'later', afterBars?: number, ids?: string[]) => {
    const target = ids ?? memberAffected;
    // Removing the last affected track means the drums are kept throughout.
    const entry =
      mode === 'keep' || !target.length
        ? ({ mode: 'keep' } as const)
        : ({ mode: 'later', afterBars: afterBars ?? options[0]! } as const);
    props.onIntentChange(applyDrumEntry(intent, group, entry, target));
  };
  const confirm = (trackId: string, value: boolean) => {
    const next = value
      ? [...new Set([...confirmedTrackIds, trackId])]
      : confirmedTrackIds.filter((id) => id !== trackId);
    if (description.mode === 'later') {
      const regrouped = drumGroup(session, intent, next);
      const ids = regrouped.members
        .map((m) => m.trackId)
        .filter((id) => affected.has(id) || id === trackId)
        .filter((id) => value || id !== trackId);
      props.onIntentChange(
        applyDrumEntry(
          intent,
          regrouped,
          ids.length ? { mode: 'later', afterBars: description.afterBars! } : { mode: 'keep' },
          ids,
        ),
      );
    }
    props.onConfirmedChange(next);
  };
  return (
    <section className="drum-control" aria-label="Drum entry options">
      <label className="field-label" htmlFor="drum-entry">
        Drums (kick excluded)
      </label>
      <div className="drum-row">
        <div className="select-wrap">
          <select
            id="drum-entry"
            value={description.mode}
            disabled={disabled || !members.length}
            onChange={(e) => {
              if (e.target.value === 'keep') setEntry('keep');
              else if (e.target.value === 'later' && options.length) setEntry('later', options[0]);
            }}
          >
            <option value="keep">Keep throughout</option>
            <option value="later" disabled={!options.length}>
              Bring in later
            </option>
            {description.mode === 'custom' && (
              <option value="custom" disabled>
                Custom per-track timing
              </option>
            )}
          </select>
          <ChevronDown size={14} />
        </div>
        {description.mode === 'later' && (
          <label className="drum-after">
            After
            <select
              aria-label="Drums enter after bars"
              value={description.afterBars}
              disabled={disabled}
              onChange={(e) => setEntry('later', Number(e.target.value))}
            >
              {options.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
            bars
            {description.entryBar !== undefined && (
              <small>enter at bar {description.entryBar}</small>
            )}
          </label>
        )}
      </div>
      <p className="drum-affected">
        {members.length === 0 ? (
          <span>No separate hat, snare or percussion track is selected in this source.</span>
        ) : description.mode === 'keep' ? (
          <span>
            Drum tracks: <strong>{list(description.memberNames)}</strong> play throughout.
          </span>
        ) : description.mode === 'later' ? (
          <span>
            Affected tracks: <strong>{list(description.affectedNames)}</strong>
            {description.affectedNames.length < members.length
              ? `. Other drum tracks play throughout.`
              : ''}
          </span>
        ) : (
          <span>
            Per-track timing for <strong>{list(description.affectedNames)}</strong> (see More
            options).
          </span>
        )}{' '}
        {(members.length > 0 || group.excluded.length > 0) && (
          <button
            className="text-button"
            aria-expanded={change}
            disabled={disabled}
            onClick={() => setChange(!change)}
          >
            {change ? 'Done' : 'Change'}
          </button>
        )}
      </p>
      {!options.length && members.length > 0 && description.mode !== 'custom' && (
        <p className="quiet">
          To bring drums in later, make the destination at least two source lengths long.
        </p>
      )}
      {change && (
        <div className="drum-change">
          {members.length > 0 && (
            <>
              <p className="quiet">Drum tracks in this arrangement</p>
              {members.map((member) => (
                <label key={member.trackId} className="drum-member">
                  <input
                    type="checkbox"
                    aria-label={`Include ${member.name} in the drum change`}
                    disabled={
                      disabled ||
                      description.mode !== 'later' ||
                      (affected.has(member.trackId) && affected.size === 1)
                    }
                    checked={description.mode === 'later' ? affected.has(member.trackId) : true}
                    onChange={(e) => {
                      const ids = e.target.checked
                        ? [...new Set([...description.affectedTrackIds, member.trackId])]
                        : description.affectedTrackIds.filter((id) => id !== member.trackId);
                      setEntry('later', description.afterBars, ids);
                    }}
                  />
                  <span>
                    <strong>{member.name}</strong>
                    <small>{member.role}</small>
                  </span>
                </label>
              ))}
            </>
          )}
          {group.excluded.length > 0 && (
            <>
              <p className="quiet">Not part of the drum change</p>
              {group.excluded.map((item) => (
                <div key={item.trackId} className="drum-excluded">
                  <span>
                    <strong>{item.name}</strong>
                    <small>{item.reason}</small>
                  </span>
                  {item.confirmable && (
                    <label className="drum-confirm">
                      <input
                        type="checkbox"
                        aria-label={`Include ${item.name} as a kick-free drum part`}
                        disabled={disabled}
                        checked={confirmedTrackIds.includes(item.trackId)}
                        onChange={(e) => confirm(item.trackId, e.target.checked)}
                      />
                      Include, it plays no kick
                    </label>
                  )}
                </div>
              ))}
            </>
          )}
          {description.mode === 'later' && affected.size === 1 && (
            <p className="quiet">To bring none of the drums in later, choose Keep throughout.</p>
          )}
          {description.mode === 'later' && description.entryBar !== undefined && (
            <p className="quiet">
              Affected tracks are left out of the first {description.afterBars} bars and enter at
              bar {description.entryBar} (destination starts at bar {bar(intent.destination.start)}
              ).
            </p>
          )}
        </div>
      )}
    </section>
  );
}
