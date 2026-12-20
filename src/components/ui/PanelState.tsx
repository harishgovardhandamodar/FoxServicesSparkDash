import type { ReactNode } from "react";
import "../../styles/panel-state.css";

const SKELETON_WIDTHS = [92, 74, 58, 84, 66];

/**
 * One consistent shape for a panel that is loading, failed, or simply has
 * nothing to show yet. Pages render it *instead of* their content only when
 * they have no data; a failed refresh over existing data stays a banner
 * (see DataStatus) so the last good values remain visible.
 */
export type PanelStateProps =
  | { kind: "loading"; label: string; rows?: number; className?: string }
  | {
      kind: "error";
      message: ReactNode;
      onRetry?: () => void;
      retryLabel?: string;
      retryDisabled?: boolean;
      className?: string;
    }
  | {
      kind: "empty";
      title?: ReactNode;
      message?: ReactNode;
      action?: ReactNode;
      className?: string;
    };

export function PanelState(props: PanelStateProps) {
  if (props.kind === "loading") {
    const rows = Math.max(1, Math.min(props.rows ?? 3, 6));
    return (
      <div
        className={`panel panel-state panel-state--loading${props.className ? ` ${props.className}` : ""}`}
        role="status"
        aria-busy="true"
      >
        <span className="panel-state__label">{props.label}</span>
        <div className="panel-state__skel" aria-hidden="true">
          {Array.from({ length: rows }, (_, i) => (
            <span
              key={i}
              className="panel-state__bar"
              style={{ width: `${SKELETON_WIDTHS[i % SKELETON_WIDTHS.length]}%` }}
            />
          ))}
        </div>
      </div>
    );
  }
  if (props.kind === "error") {
    return (
      <div
        className={`panel panel-state panel-state--error${props.className ? ` ${props.className}` : ""}`}
        role="alert"
      >
        <span className="panel-state__message">{props.message}</span>
        {props.onRetry && props.retryLabel ? (
          <button
            type="button"
            className="btn btn--sm"
            disabled={props.retryDisabled}
            onClick={props.onRetry}
          >
            {props.retryLabel}
          </button>
        ) : null}
      </div>
    );
  }
  return (
    <div
      className={`panel panel-state panel-state--empty${props.className ? ` ${props.className}` : ""}`}
      role="status"
    >
      {props.title ? <b className="panel-state__title">{props.title}</b> : null}
      {props.message ? <span className="panel-state__message">{props.message}</span> : null}
      {props.action}
    </div>
  );
}
