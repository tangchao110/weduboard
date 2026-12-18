// 题卡的屏幕空间浮层：「⋯」更多菜单、「继续出题」意图预设。画在屏幕坐标（不随画布缩放变小），跟随题卡位置。
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { store } from '../board/store';
import { useStore } from '../board/useStore';
import { Icon } from '../ui/icons';
import { ui } from '../ui/uiStore';
import { deleteCardInteractive } from './deleteCard';
import { runRegenerate, useRegenBusy } from './regenBusy';
import { BranchBuilder } from './BranchBuilder';
import { composeBranchParams, describeBranchSelection, type BranchSelection } from './branchPresets';
import { withTypeMix, type TypeMixMap } from '../ai/typeMix';
import type { QuestionType } from '../ai/types';
import { branchBlockReason, defaultFigureConditions, genParamsOf } from './branch';
import { buildIndex } from './tree';
import { DEFAULT_PARAMS } from '../ai/ParamsStep';
import { prefs, sessionBusy, startBranch } from '../ai/genSession';
import { addCardsToPaper } from '../exam/basketOps';
import { saveCardToBank } from '../bank/bankOps';
import { tidyTreeOf } from './arrange';
import { usePaperState } from '../exam/paperStore';
import { paperNumbers } from '../exam/basket';
import { isHtmlPreview } from '../lib/backend';

type Notify = (m: string, k?: 'info' | 'error') => void;

/** 跟随锚点元素的浮层；点外部 / Esc 关闭。 */
export function AnchoredPop({ anchor, onClose, children, className = '', width = 260 }: { anchor: string; onClose: () => void; children: ReactNode; className?: string; width?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useStore((s) => s.version);
  useLayoutEffect(() => {
    let raf = 0;
    const tick = () => {
      const a = document.querySelector(anchor) as HTMLElement | null;
      if (!a) {
        onClose();
        return;
      }
      const r = a.getBoundingClientRect();
      const h = ref.current?.offsetHeight ?? 200;
      const W = window.innerWidth;
      const H = window.innerHeight;
      let left = r.right + 8;
      if (left + width > W - 8) left = Math.max(8, r.left - width - 8);
      let top = Math.min(Math.max(8, r.top - 6), H - h - 8);
      if (top < 8) top = 8;
      setPos((p) => (p && Math.abs(p.left - left) < 0.5 && Math.abs(p.top - top) < 0.5 ? p : { left, top }));
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [anchor, width, onClose]);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (ref.current?.contains(t) || t.closest(anchor)) return;
      onClose();
    };
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('keydown', key);
    };
  }, [anchor, onClose]);
  return (
    <div ref={ref} className={`pop ${className}`} style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999, width }} role="menu">
      {children}
    </div>
  );
}

export function CardMenu({ cardId, aiReady, notify, onEdit, onTree, examAllowed }: { cardId: string; aiReady: { ok: boolean; reason?: string }; notify: Notify; onEdit: (id: string) => void; onTree: (id: string) => void; examAllowed: boolean }) {
  const card = useStore((s) => s.board.cards.find((c) => c.id === cardId));
  const boardId = useStore((s) => s.board.id);
  const paper = usePaperState().paper;
  const busy = useRegenBusy();
  const close = () => ui.setCardMenu(null);
  if (!card) return null;
  const no = paperNumbers(paper, boardId).get(card.id);
  const canRegen = !card.demo && !card.tutorial && (card.source || card.gen?.mode === 'branch' || card.gen?.compose?.request || card.gen?.bank);
  const canBranch = !card.demo && !card.tutorial;
  const item = (label: ReactNode, onClick: () => void, opts: { disabled?: boolean; hint?: string; danger?: boolean } = {}) => (
    <button
      className={`pop-item ${opts.danger ? 'danger' : ''}`}
      role="menuitem"
      disabled={opts.disabled}
      title={opts.hint}
      onClick={() => {
        close();
        onClick();
      }}
    >
      {label}
    </button>
  );
  return (
    <AnchoredPop anchor={`[data-card-menu="${cardId}"]`} onClose={close} width={232}>
      {item(
        <>
          <Icon name="edit" size={16} /> 编辑与审核
        </>,
        () => onEdit(card.id),
      )}
      {canRegen &&
        item(
          <>
            <Icon name="refresh" size={16} /> 换一道
          </>,
          () => void runRegenerate(card.id, aiReady, notify),
          { disabled: busy.has(card.id) || !aiReady.ok, hint: aiReady.ok ? '把本题换成另一道（旧版本可回退，不新增子题）' : aiReady.reason },
        )}
      {canBranch &&
        item(
          <>
            <Icon name="spark" size={16} /> 继续出题…
          </>,
          () => ui.setBranchPop(card.id),
          { hint: '基于此题生成子题（本题保留不变）' },
        )}
      {item(
        <>
          <Icon name="tree" size={16} /> 题目树
        </>,
        () => onTree(card.id),
      )}
      {item(
        <>
          <Icon name="layout" size={16} /> 整理这棵树的布局
        </>,
        () => {
          const n = tidyTreeOf(card.id);
          notify(n ? `已整理 ${n} 张题卡（右键空白处可「撤销整理」）` : '这棵题目树已经很整齐了');
        },
        { hint: '父题在左、子题按层排成整齐的列（会移动这棵树里的题卡）' },
      )}
      {examAllowed &&
        (no != null
          ? item(
              <>
                <Icon name="paper" size={16} /> 已在试卷 · 第 {no} 题
              </>,
              () => {
                ui.setFocusItem(paper!.items[no - 1]?.id ?? null);
                ui.setExamOpen(true);
              },
              { hint: '打开组卷工作台' },
            )
          : item(
              <>
                <Icon name="paper" size={16} /> 加入试卷
              </>,
              () => void addCardsToPaper([card], notify),
              { disabled: !!store.board.tutorial, hint: '加入当前试卷（快照；之后改题卡不影响试卷）' },
            ))}
      {!isHtmlPreview && canBranch &&
        item(
          <>
            <Icon name="bank" size={16} /> 收入题库
          </>,
          () => void saveCardToBank(card, store.board, notify).catch((e) => notify(`收入题库失败：${e instanceof Error ? e.message : String(e)}`, 'error')),
          { hint: '保存到服务器题库，后续可供 AI 参照出题或组卷' },
        )}
      <div className="pop-sep" />
      {item(
        <>
          <Icon name="trash" size={16} /> 删除题卡
        </>,
        () => void deleteCardInteractive(card.id),
        { danger: true },
      )}
    </AnchoredPop>
  );
}

export function BranchPop({ cardId, aiReady, notify, big }: { cardId: string; aiReady: { ok: boolean; reason?: string }; notify: Notify; big: boolean }) {
  const card = useStore((s) => s.board.cards.find((c) => c.id === cardId));
  const cards = useStore((s) => s.board.cards);
  const tutorialBoard = useStore((s) => !!s.board.tutorial);
  const close = () => ui.setBranchPop(null);
  if (!card) return null;
  const block = branchBlockReason(card, tutorialBoard);
  const img = card.question.figure?.image;
  const inherited = genParamsOf(card);
  const base = {
    ...DEFAULT_PARAMS,
    ...(inherited ?? prefs.params()),
    type: card.question.type,
    types: [card.question.type],
    typeMix: undefined,
    extra: undefined,
  };
  const busy = sessionBusy();
  const disabled = !!block || !aiReady.ok || busy;
  const reason = block ?? (!aiReady.ok ? aiReady.reason : busy ? '还有未处理的草稿或进行中的出题' : '');
  const handleGenerate = (sel: BranchSelection, count: number, _types: QuestionType[], sendFigure: boolean, typeMix: TypeMixMap) => {
    const params = withTypeMix(composeBranchParams(base, sel, count), typeMix, 5);
    const label = describeBranchSelection(sel);
    const ok = startBranch(card.id, {
      params,
      extra: params.extra ?? '',
      figCond: defaultFigureConditions(card, buildIndex(cards)),
      sendFigure: sendFigure && !!img,
    });
    if (ok) {
      close();
      notify(`正在基于题卡生成「${label}」子题，草稿会出现在它右侧`);
    }
  };
  return (
    <AnchoredPop anchor={`[data-branch-knob="${cardId}"]`} onClose={close} width={big ? 404 : 364} className={`branch-pop ${big ? 'is-big' : ''}`}>
      <div className="pop-title">
        <Icon name="spark" size={16} /> 继续出题
        <span className="muted small">新增子题，本题不变</span>
      </div>
      {reason && <div className="notice warn small">{reason}</div>}
      <BranchBuilder
        key={card.id}
        baseParams={base}
        disabled={disabled}
        customDisabled={!!block}
        hasImage={!!img}
        onGenerate={handleGenerate}
        onCustom={() => {
          close();
          ui.open({ kind: 'branch', cardId: card.id });
        }}
      />
      <p className="muted small pop-note">
        只发送这道题的题干、选项与图形条件，不发送答案、解析与整块白板。子题待审核、不继承题图。
      </p>
    </AnchoredPop>
  );
}
