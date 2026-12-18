// 选区旁的「快速出题」浮条（替代侧栏向导，作为默认入口）。
// - 主按钮一次点击：组合快照 → 识别 → 无不确定项就直接生成（可在偏好里改为每次先核对）
// - ▾ 调整：题型 / 难度 / 数量、学段学科摘要、教学目标与额外要求、快照缩略图（点开可遮挡）
// - 首次使用：主按钮先展开缩略图与隐私提示，再点一次才发送（之后直接发送）
// - 投屏：只有大号主按钮与数量步进
import { SubjectField } from '../subjects/SubjectField';
import { useEffect, useRef, useState } from 'react';
import { store } from '../board/store';
import { ensureAssets } from '../images/assets';
import { isHtmlPreview } from '../lib/backend';
import { TUTORIAL_PARAMS } from '../tutorial/script';
import { Icon } from '../ui/icons';
import type { BBox } from '../board/types';
import { worldToScreen } from '../board/camera';
import { useStore } from '../board/useStore';
import type { ViewEnv } from '../ui/display';
import { clampPresentCount } from '../ui/display';
import { ui } from '../ui/uiStore';
import { askChoice } from '../ui/ChoiceDialog';
import { AiNotice, aiAvailability, type HealthState } from './AiStatus';
import { DEFAULT_PARAMS, ExtraField } from './ParamsStep';
import { Switch } from '../ui/controls';
import { GradeField } from './GradeField';

import { SnapshotPreview } from './PreviewStep';
import { composeSnapshot, type Snapshot, type MaskRect } from './snapshot';
import { DIFFICULTIES } from './types';
import { TypePicker } from './TypePicker';
import { mixLabel, selectedTypes, setTotalCountInMix } from './typeMix';
import {
  ackPrivacy,
  cancelSession,
  genSession,
  closeSession,
  keepDrafts,
  manualEntry,
  placeDemo,
  prefs,
  prepareBoardSession,
  privacyAcked,
  recognizeNow,
  runPrimary,
  sessionBusy,
  sessionFor,
  setExtra,
  setMasks,
  setParams,
  useGenSession,
  type SessionState,
  type TutorialScript,
} from './genSession';
import { SegGroup } from '../ui/Segmented';

type Notify = (m: string, k?: 'info' | 'error') => void;

interface Props {
  ids: string[];
  bbox: BBox;
  env: ViewEnv;
  health: HealthState;
  online: boolean;
  onRefreshHealth: () => void;
  tutorial?: TutorialScript;
  notify: Notify;
  exporting: boolean;
  onExportPng: () => void;
}

function Thumb({ snapshot, masks, onClick }: { snapshot: Snapshot; masks: MaskRect[]; onClick: () => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const composed = composeSnapshot(snapshot, masks);
    c.width = composed.width;
    c.height = composed.height;
    c.getContext('2d')!.drawImage(composed, 0, 0);
  }, [snapshot, masks]);
  return (
    <button className="snap-thumb" onClick={onClick} title="这就是将发送给 AI 的全部内容。点击放大检查、遮挡局部">
      <canvas ref={ref} />
      <span className="snap-thumb-cap">
        <Icon name="mask" size={13} /> {masks.length ? `${masks.length} 处遮挡 · ` : ''}点击放大 / 遮挡
      </span>
    </button>
  );
}

/** 遮挡对话框：大图预览，拖框遮挡（所见即所发）。 */
export function MaskDialog({ s, onClose }: { s: SessionState; onClose: () => void }) {
  if (s.origin.kind !== 'board') return null;
  const busy = s.stage === 'recognizing' || s.stage === 'generating';
  return (
    <div className="choice-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="mask-dialog" role="dialog" aria-label="检查与遮挡将发送的内容">
        <div className="sec-head">
          <h3>将发送给 AI 的内容</h3>
          <span className="muted small">仅选区 · {s.origin.snapshot.regions.length} 个区域（蓝色编号自动添加）</span>
        </div>
        <SnapshotPreview snapshot={s.origin.snapshot} masks={s.masks} onMasks={setMasks} editable={!busy} />
        <p className="muted small">只发送上图，不发送整块白板与题卡。选区里的插图会按选区重新绘制（不含原文件和 EXIF）。请确认不含学生姓名等个人信息，有就用「遮挡局部」盖住。</p>
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <button className="btn-primary btn-sm" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
}

/** 有未处理草稿时开始新出题：先问老师怎么处理旧草稿。 */
export async function resolveBusySession(notify: Notify): Promise<boolean> {
  const cur = genSession.get();
  if (!cur || !sessionBusy(cur)) return true;
  if (cur.stage === 'recognizing' || cur.stage === 'generating') {
    notify('上一次出题还在进行中：等它完成或先取消', 'error');
    return false;
  }
  const v = await askChoice({
    title: `还有 ${cur.drafts.length} 道草稿未处理`,
    message: '开始新的出题前，先处理上一批草稿：',
    options: [
      { value: 'keep', label: '全部保留为题卡', kind: 'primary' },
      { value: 'drop', label: '全部丢弃', kind: 'danger' },
    ],
  });
  if (v === 'keep') await keepDrafts();
  else if (v === 'drop') closeSession();
  else return false;
  closeSession();
  return true;
}

export function QuickBar({ ids, bbox, env, health, online, onRefreshHealth, tutorial, notify, exporting, onExportPng }: Props) {
  const all = useGenSession();
  const s = sessionFor(ids);
  const vp = useStore((st) => st.board.viewport);
  const [pop, setPop] = useState(false);
  const [mask, setMask] = useState(false);
  const [more, setMore] = useState(false);
  const avail = tutorial ? { ok: true as const } : aiAvailability(health, online);
  const big = env === 'present';
  const params = s?.params ?? (tutorial ? { ...DEFAULT_PARAMS, ...TUTORIAL_PARAMS } : prefs.params());
  const acked = !!tutorial || privacyAcked();
  const stage = s?.stage ?? 'previewing';
  const busy = stage === 'recognizing' || stage === 'generating';
  const otherBusy = !!all && all !== s && sessionBusy(all);

  // 选区换了：没开始的旧会话直接丢掉
  useEffect(() => {
    if (all && !s && !sessionBusy(all) && all.origin.kind === 'board') closeSession();
  }, [all, s]);
  useEffect(() => {
    if (busy) setPop(false);
  }, [busy]);
  // 右键菜单「用选区出题」
  const mainRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    const go = () => mainRef.current();
    window.addEventListener('wb:quick-generate', go);
    return () => window.removeEventListener('wb:quick-generate', go);
  }, []);

  const ensure = async (): Promise<SessionState | null> => {
    if (s) return s;
    if (!(await resolveBusySession(notify))) return null;
    // 选区里的图片必须真实绘入快照：先确认都已从本机读出，读不到就不进入出题流程
    const missing = await ensureAssets(store.getElements(ids));
    if (missing.length) {
      notify(`选区中有 ${missing.length} 张图片未能从本机读取，无法生成快照。请稍后重试，或取消选中这些图片。`, 'error');
      return null;
    }
    if (ids.some((id) => !store.getElement(id))) return null;
    const n = prepareBoardSession(ids, tutorial);
    if (!n) notify('无法读取选区内容', 'error');
    return n;
  };

  const main = async () => {
    if (!avail.ok) {
      setPop(true);
      await ensure();
      return;
    }
    if (!acked && !pop) {
      // 首次使用：先让老师看到发送内容与隐私提示
      await ensure();
      setPop(true);
      return;
    }
    const cur = await ensure();
    if (!cur) return;
    if (!acked) ackPrivacy();
    setPop(false);
    runPrimary();
  };

  mainRef.current = () => void main();

  const p1 = worldToScreen(vp, { x: (bbox.minX + bbox.maxX) / 2, y: bbox.maxY });
  const left = Math.min(Math.max(p1.x, 200), window.innerWidth - 200);
  const top = Math.min(p1.y + 16, window.innerHeight - (big ? 84 : 64));

  const label =
    stage === 'recognizing'
      ? '正在识别…'
      : stage === 'generating'
        ? s?.progress || '正在生成…'
        : stage === 'confirming'
          ? '核对后继续 ▸'
          : stage === 'reviewing' || stage === 'configuring'
            ? `再出 ${params.count} 道`
            : big
              ? `出 ${params.count} 道`
              : `出 ${params.count} 道 · ${mixLabel(params)} · ${params.difficulty}`;

  const extraOn = !!(s?.extra.trim() || params.goal.trim());

  return (
    <>
      <div className={`sel-bar quick-bar ${big ? 'is-big' : ''}`} style={{ left, top }} onPointerDown={(e) => e.stopPropagation()}>
        {!big && !tutorial && <span className="sel-count">已选 {ids.length} 项</span>}
        {busy ? (
          <div className="quick-progress">
            <span className="spinner" />
            <span className="quick-progress-t">{label}</span>
            <button className="btn-ghost btn-sm" onClick={cancelSession}>
              取消
            </button>
          </div>
        ) : (
          <div className="split-btn">
            <button
              className="btn-primary split-main"
              data-tour="sel-ai"
              disabled={otherBusy}
              title={otherBusy ? '上一次出题还没处理完' : tutorial ? tutorial.banner : avail.ok ? '把选中的板书发给 AI 出题（识别无不确定项时直接生成）' : avail.reason}
              onClick={() => void main()}
            >
              <Icon name="spark" size={big ? 20 : 15} /> {label}
              {extraOn && <span className="dot-on" title="本次带有教学目标或额外要求" />}
            </button>
            {!big && !tutorial && (
              <button className={`btn-primary split-more ${pop ? 'is-on' : ''}`} data-tour="sel-adjust" aria-label="调整出题参数" title="调整题型、难度、数量，查看将发送的内容" onClick={() => void ensure().then((x) => x && setPop((v) => !v))}>
                ▾
              </button>
            )}
          </div>
        )}
        {big && !busy && !tutorial && (
          <div className="stepper" aria-label="数量">
            <button
              aria-label="少一道"
              onClick={() =>
                void ensure().then((x) => x && setParams(setTotalCountInMix(x.params, clampPresentCount(x.params.count - 1), 5)))
              }
              disabled={params.count <= selectedTypes(params).length}
            >
              −
            </button>
            <span>{params.count}</span>
            <button
              aria-label="多一道"
              onClick={() =>
                void ensure().then((x) => x && setParams(setTotalCountInMix(x.params, clampPresentCount(x.params.count + 1), 5)))
              }
              disabled={params.count >= 5}
            >
              +
            </button>
          </div>
        )}
        {!big && !tutorial && (
          <>
            <button className="btn-ghost btn-sm" title="检查将发送的内容，遮挡局部（例如学生姓名）" disabled={busy} onClick={() => void ensure().then((x) => x && setMask(true))}>
              <Icon name="mask" size={15} /> 遮挡
            </button>
            <button className="btn-ghost btn-sm" title="手绘转图：把圈选的手绘草图（三角形、长方体、数轴、坐标系、电路…）整理成规范的图，保留标注与比例" disabled={busy} onClick={() => ui.openStudio({ mode: 'sketch', sketchIds: [...ids] })}>
              <Icon name="image" size={15} /> 手绘转图
            </button>
            <span className="tb-sep" />
            <button className="btn-ghost btn-sm" disabled={exporting} onClick={onExportPng}>
              <Icon name="image" size={15} /> PNG
            </button>
            <button className="btn-ghost btn-sm" onClick={() => store.commitRemove(store.selection)} title="删除（Delete）">
              <Icon name="trash" size={16} />
            </button>
          </>
        )}
      </div>

      {s?.stage === 'failed' && s.error && !pop && (
        <div className="quick-pop quick-err" style={{ left, top: top + 52 }} onPointerDown={(e) => e.stopPropagation()}>
          <div className="notice error small">
            <b>{s.failedAt === 'recognizing' ? '识别失败' : '出题失败'}</b>：{s.error.message}
            <div className="actions">
              <button className="btn-plain btn-sm" disabled={!avail.ok} onClick={() => void main()}>
                {s.failedAt === 'recognizing' ? '重试识别' : '重试生成'}
              </button>
              {s.failedAt === 'recognizing' && !tutorial && (
                <button
                  className="btn-ghost btn-sm"
                  onClick={() => {
                    manualEntry();
                    ui.open({ kind: 'session' });
                  }}
                >
                  改为手动描述
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      {pop && s && !busy && (
        <div className="quick-pop" style={{ left, top: top + 52 }} onPointerDown={(e) => e.stopPropagation()}>
          {tutorial ? <div className="tutorial-banner small">{tutorial.banner}</div> : <AiNotice health={health} online={online} onRetry={onRefreshHealth} />}
          {!tutorial && avail.kind === 'config' && (
            <div className="demo-entry">
              <p className="muted small">未配置模型时，可放置内置演示题卡来体验题卡、审核、投屏与导出（显著标注「演示数据」，与圈选内容无关）。</p>
              <button className="btn-plain btn-sm" onClick={placeDemo}>
                放置演示题卡
              </button>
            </div>
          )}
          {s.origin.kind === 'board' && (
            <div className="quick-snap" data-tour="ai-preview">
              <Thumb snapshot={s.origin.snapshot} masks={s.masks} onClick={() => setMask(true)} />
              <div className="quick-snap-text">
                <b>{isHtmlPreview ? 'AI 识别左侧选区' : '只发送左图'}</b>
                <span className="muted small">{isHtmlPreview ? '板书和原始插图存于试用工作区。' : '不含整块白板与题卡。'}{acked ? '请确认不含学生姓名等个人信息。' : ''}</span>
                {!acked && <span className="notice info small">首次使用：请确认上图不含学生姓名等个人信息（可点图遮挡）。点下方「出题」即表示已确认，之后不再提示。</span>}
              </div>
            </div>
          )}
          <div className="quick-params" data-tour="ai-params">
            <div className="qp-row is-top">
              <span className="qp-k">题型</span>
              <TypePicker params={params} onParams={setParams} compact maxCount={5} />
            </div>
            <div className="qp-row">
              <span className="qp-k">难度</span>
              <SegGroup as="div">
                {DIFFICULTIES.map((d) => (
                  <button key={d} className={params.difficulty === d ? 'is-on' : ''} onClick={() => setParams({ ...params, difficulty: d })}>
                    {d}
                  </button>
                ))}
              </SegGroup>
            </div>
            <div className="qp-row">
              <span className="qp-k">学段</span>
              <GradeField seg value={params.grade} onChange={(v) => setParams({ ...params, grade: v })} />
            </div>
            <div className="qp-row">
              <span className="qp-k">学科</span>
              <SubjectField compact params={params} onParams={setParams} />
            </div>
            <button className="link-btn qp-more" onClick={() => setMore((v) => !v)}>
              {more ? '▾' : '▸'} 教学目标 / 额外要求{extraOn ? '（已填写）' : ''}
            </button>
            {more && (
              <div className="qp-extra">
                <label className="field-label">
                  <span>教学目标（可选）</span>
                  <input className="field" maxLength={200} placeholder="例如：会由图象求一次函数解析式" value={params.goal} onChange={(e) => setParams({ ...params, goal: e.target.value })} />
                </label>
                <ExtraField value={s.extra} onChange={setExtra} params={params} />
              </div>
            )}
          </div>
          <Switch size="sm" checked={prefs.reviewRecognition()} onChange={prefs.setReviewRecognition} label="识别后先停下来核对（不自动生成）" />
          <div className="quick-pop-foot">
            {!tutorial && (
              <button
                className="link-btn"
                disabled={!avail.ok}
                onClick={() => {
                  manualEntry();
                  setPop(false);
                  ui.open({ kind: 'session' });
                }}
              >
                跳过识别，手动描述…
              </button>
            )}
            <button
              className="link-btn"
              onClick={() => {
                setPop(false);
                ui.open({ kind: 'session' });
              }}
            >
              详细设置…
            </button>
            {!tutorial && (
              <button
                className="link-btn"
                title="不用板书原题：按知识点直接出题（预填识别出的知识点）"
                onClick={() => {
                  setPop(false);
                  ui.openCompose({ points: s.recognition?.topics ?? [] });
                }}
              >
                按知识点出题…
              </button>
            )}
            <span className="spacer" />
            <button className="btn-primary btn-sm" data-tour="ai-generate" disabled={!avail.ok} onClick={() => void main()}>
              <Icon name="spark" size={14} /> 出 {params.count} 道
            </button>
          </div>
        </div>
      )}
      {mask && s && <MaskDialog s={s} onClose={() => setMask(false)} />}
    </>
  );
}

/** 选区已取消、但会话还在识别/失败时：在原选区下方显示状态（取消 / 重试）。 */
export function SessionBar({ s, env, avail }: { s: SessionState; env: ViewEnv; avail: { ok: boolean } }) {
  const vp = useStore((st) => st.board.viewport);
  if (s.origin.kind !== 'board') return null;
  if (!(s.stage === 'recognizing' || s.stage === 'failed' || (s.stage === 'generating' && !s.drafts.length && !s.slots.length))) return null;
  const b = s.origin.bbox;
  const p = worldToScreen(vp, { x: (b.minX + b.maxX) / 2, y: b.maxY });
  const left = Math.min(Math.max(p.x, 200), window.innerWidth - 200);
  const top = Math.min(p.y + 16, window.innerHeight - 64);
  return (
    <div className={`sel-bar quick-bar ${env !== 'desk' ? 'is-big' : ''}`} style={{ left, top }} onPointerDown={(e) => e.stopPropagation()}>
      {s.stage === 'failed' ? (
        <>
          <span className="quick-error">{s.failedAt === 'recognizing' ? '识别失败' : '出题失败'}：{s.error?.message}</span>
          <button className="btn-plain btn-sm" disabled={!avail.ok} onClick={() => (s.failedAt === 'recognizing' ? void recognizeNow() : runPrimary())}>
            重试
          </button>
          <button className="btn-ghost btn-sm" onClick={closeSession}>
            关闭
          </button>
        </>
      ) : (
        <div className="quick-progress">
          <span className="spinner" />
          <span className="quick-progress-t">{s.stage === 'recognizing' ? '正在识别…' : s.progress || '正在生成…'}</span>
          <button className="btn-ghost btn-sm" onClick={cancelSession}>
            取消
          </button>
        </div>
      )}
    </div>
  );
}
