import React from 'react';
import {Button} from 'antd';
import {bytes, clockTime, wallTime} from '../../base/time';
import type {Recording} from '../../components/contracts/types';
import {useI18n} from '../common/i18n';
import {Icon} from '../../ui/Icon';

export function Files({
  files,
  rec,
  activate,
  remove,
  open,
  openFolder,
  clear,
  joined,
  setJoined,
  group,
}: {
  files: Recording[];
  rec?: Recording;
  activate: (id: string) => void;
  remove: (id: string) => void;
  open: () => void;
  openFolder: () => void;
  clear: () => void;
  joined: boolean;
  setJoined: (v: boolean) => void;
  group: (id: string) => void;
}) {
  const {t} = useI18n();
  return (
    <>
      <div className="section-label">
        <h3>{t.fileListTitle}</h3>
        <span>{t.filesUnit(files.length)}</span>
      </div>
      <div className="file-tools">
        {files.length > 0 && (
          <Button size="small" onClick={open} data-hint="files" data-tip={t.tips.appendFiles}>
            {t.importBtn}
          </Button>
        )}
        <Button size="small" onClick={openFolder} data-hint="files" data-tip={t.tips.importFolder}>
          {t.folderBtn}
        </Button>
        {files.length > 0 && (
          <Button size="small" danger onClick={clear} data-tip={t.tips.clearFiles}>
            {t.clearFilesBtn}
          </Button>
        )}
      </div>
      {files.length > 0 && (
        <div className="group-bar">
          <label className="join-toggle" data-tip={t.tips.joinToggle}>
            <input type="checkbox" checked={joined} onChange={(e) => setJoined(e.target.checked)} />
            <span>{t.joinByCamera}</span>
          </label>
          <select
            className="camera-select"
            aria-label={t.playCameraAria}
            data-tip={t.tips.cameraSelect}
            value={rec?.camera ?? ''}
            onChange={(e) => {
              const r = files.find((f) => f.camera === e.target.value);
              if (r) group(r.id);
            }}
          >
            {[...new Set(files.map((f) => f.camera))].map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
        </div>
      )}
      {files.length === 0 ? (
        <button
          className="drop-card"
          data-hint="files"
          data-tip={t.tips.importFiles}
          onClick={open}
        >
          <Icon name="open" size={24} />
          <b>{t.importBtn}</b>
          <small>{t.dropCardSub}</small>
        </button>
      ) : (
        <div className="file-list">
          {files.map((f) => (
            <div key={f.id} className={'file-row ' + (f.id === rec?.id ? 'active' : '')}>
              <button data-tip={t.tips.fileRow} onClick={() => activate(f.id)}>
                <Icon name="file" />
                <span>
                  <b>{f.relativePath || f.file.name}</b>
                  <small>
                    {f.error
                      ? t.fileErr
                      : f.keys
                        ? t.fileReady
                        : t.fileIndexing(Math.round(f.progress * 100))}{' '}
                    · {bytes(f.file.size)}
                  </small>
                </span>
              </button>
              <button
                className="icon-btn"
                aria-label={t.removeFileAria(f.file.name)}
                data-tip={t.tips.removeFile}
                onClick={() => remove(f.id)}
              >
                <Icon name="close" size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
      {rec?.error && (
        <p role="alert" className="error">
          {rec.error}
        </p>
      )}
      <div className="section-label divider">
        <h3>{t.videoInfoTitle}</h3>
      </div>
      <dl className="metadata">
        {[
          [t.metaContainer, rec?.info?.container],
          [
            t.metaCodec,
            rec?.info &&
              (rec.info.codec === 'h264'
                ? 'H.264 ' +
                  (({66: 'Baseline', 77: 'Main', 100: 'High'} as Record<number, string>)[
                    rec.info.profile!
                  ] ?? '') +
                  ' L' +
                  rec.info.level! / 10
                : rec.info.codec.toUpperCase()),
          ],
          [t.metaResolution, rec?.info && rec.info.width + ' × ' + rec.info.height],
          [t.metaFps, rec?.info && rec.info.fps + ' fps'],
          [t.metaDuration, rec?.info && clockTime(rec.info.duration)],
          [
            t.metaAudio,
            rec?.info &&
              (rec.info.audio
                ? rec.info.audio + (rec.info.kind === 2 ? '' : t.metaAudioMuted)
                : t.metaNoAudio),
          ],
          [
            t.metaAudioOffset,
            rec?.info?.audioOffset != null &&
              (rec.info.audioOffset < 0 ? '−' : '+') + clockTime(Math.abs(rec.info.audioOffset)),
          ],
          [t.metaOriginPts, rec?.info?.origin],
          [t.metaTimeBase, rec?.info && '1 / ' + Math.round(1 / rec.info.timeBase)],
          [t.metaKeyframes, rec?.keys?.length],
          [
            t.metaWallStart,
            rec?.info
              ? rec.info.wall == null
                ? t.unknownShort
                : wallTime(rec.info.wall, 0).slice(0, 19)
              : undefined,
          ],
        ].map(([k, v]) => (
          <div key={String(k)}>
            <dt>{k}</dt>
            <dd>{v === undefined || v === null || typeof v === 'boolean' ? '—' : v}</dd>
          </div>
        ))}
      </dl>
      {rec?.info && rec.info.kind !== 2 && rec.info.audio && (
        <small className="audio-note">
          {t.audioNoteBase}
          {Math.abs(rec.info.audioOffset ?? 0) > 5 ? t.audioNoteLargeOffset : t.audioNoteKeepPts}
        </small>
      )}
    </>
  );
}
