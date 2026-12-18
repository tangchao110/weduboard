import { useEffect, useRef } from 'react';
import { SUBJECT_IDS, SUBJECTS, type SubjectId } from '../subjects/subjects';
import type { TeachingContextItem } from '../harness/api';
import { Icon } from './icons';
import { SegGroup } from './Segmented';

interface Props {
  open: boolean;
  onClose: () => void;
  aiConfigured: boolean;
  managedAi?: boolean;
  subject: SubjectId;
  onChangeSubject: (id: SubjectId) => void;
  contexts: TeachingContextItem[];
  activeContext: TeachingContextItem | null;
  onActivateContext: (id: string | null) => void;
  onOpenModels: () => void;
  onOpenContexts: () => void;
  onOpenAbout: () => void;
  onBackup: () => void;
  onTutorial: () => void;
  onMoreMenu: () => void;
}

export function SettingsPopover({
  open,
  onClose,
  aiConfigured,
  managedAi,
  subject,
  onChangeSubject,
  contexts,
  activeContext,
  onActivateContext,
  onOpenModels,
  onOpenContexts,
  onOpenAbout,
  onBackup,
  onTutorial,
  onMoreMenu,
}: Props) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('[data-settings-toggle]')) return;
      if (ref.current && !ref.current.contains(t)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div ref={ref} className="settings-pop" role="dialog" aria-label="设置与教研护栏">
      <div className="sp-section">
        <div className="sp-head">{managedAi ? '试用 AI 服务' : 'AI 模型与路由'}</div>
        <button
          type="button"
          className="sp-row is-card"
          onClick={() => {
            onClose();
            onOpenModels();
          }}
        >
          <span className="sp-row-icon">
            <Icon name="cpu" size={16} />
          </span>
          <span className="sp-row-main">
            <strong>
              {managedAi ? '检查 AI 连接' : aiConfigured ? 'AI 模型与路由' : '开通 AI 识图与出题'}
              <span className={`sp-status ${aiConfigured ? 'is-ok' : 'is-warn'}`}>{aiConfigured ? '已就绪' : managedAi ? '未就绪' : '未配置'}</span>
            </strong>
            <small>{managedAi ? '模型由试用服务提供' : aiConfigured ? '管理模型服务与任务分工' : '查看开通步骤，或连接本机 Ollama'}</small>
          </span>
          <span className="sp-row-arrow">
            <Icon name="chevronRight" size={15} />
          </span>
        </button>
      </div>

      <div className="sp-section">
        <div className="sp-head">
          <span>教学进度与超纲护栏 · {SUBJECTS[subject].label}</span>
          {activeContext && (
            <button
              type="button"
              className="sp-head-act"
              onClick={() => {
                onActivateContext(null);
                onClose();
              }}
            >
              停用
            </button>
          )}
        </div>

        {contexts.length > 0 && (
          <div className="sp-ctx-list">
            {contexts.map((c) => (
              <button
                key={c.id}
                type="button"
                className={`sp-ctx-item ${c.isActive ? 'is-active' : ''}`}
                onClick={() => {
                  onActivateContext(c.isActive ? null : c.id);
                  onClose();
                }}
              >
                <span className="sp-ctx-check" aria-hidden="true">
                  {c.isActive ? '✓' : ''}
                </span>
                <span className="sp-ctx-text">
                  <strong>{c.name}</strong>
                  <small>{c.forbiddenPoints.length ? `禁超纲：${c.forbiddenPoints.slice(0, 3).join('、')}` : c.textbook || '通用进度'}</small>
                </span>
              </button>
            ))}
          </div>
        )}

        <button
          type="button"
          className="sp-row"
          onClick={() => {
            onClose();
            onOpenContexts();
          }}
        >
          <span className="sp-row-icon">
            <Icon name="shield" size={16} />
          </span>
          <span className="sp-row-main">
            <strong>管理教学进度与超纲护栏…</strong>
            <small>设置教材章节边界、禁超纲解法与自动配图</small>
          </span>
          <span className="sp-row-arrow">
            <Icon name="chevronRight" size={15} />
          </span>
        </button>
      </div>

      <div className="sp-section">
        <div className="sp-head">本板书学科</div>
        <SegGroup className="sp-subj-seg" role="radiogroup" aria-label="本板书学科">
          {SUBJECT_IDS.map((id) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={subject === id}
              className={subject === id ? 'is-on' : ''}
              onClick={() => onChangeSubject(id)}
            >
              {SUBJECTS[id].label}
            </button>
          ))}
        </SegGroup>
      </div>

      {!managedAi && (
        <div className="sp-section">
          <button type="button" className="sp-row" onClick={() => { onClose(); onBackup(); }}>
            <span className="sp-row-icon"><Icon name="folder" size={16} /></span>
            <span className="sp-row-main">
              <strong>数据备份与迁移</strong>
              <small>导出全部数据，或在新电脑上导入备份</small>
            </span>
            <span className="sp-row-arrow"><Icon name="chevronRight" size={15} /></span>
          </button>
        </div>
      )}

      <div className="sp-foot">
        <button
          type="button"
          className="sp-foot-btn"
          onClick={() => {
            onClose();
            onTutorial();
          }}
        >
          <Icon name="help" size={14} />
          <span>演示教程</span>
        </button>
        <button
          type="button"
          className="sp-foot-btn"
          onClick={() => {
            onClose();
            onOpenAbout();
          }}
        >
          <Icon name="heart" size={14} />
          <span>关于</span>
        </button>
        <button
          type="button"
          className="sp-foot-btn"
          onClick={() => {
            onClose();
            onMoreMenu();
          }}
        >
          <Icon name="more" size={14} />
          <span>更多</span>
        </button>
      </div>
    </div>
  );
}
