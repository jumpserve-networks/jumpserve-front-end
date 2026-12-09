import type { ReactNode } from "react";
import type { DependencyDetail, PaperDetailNode } from "@/lib/paper-detail-dependencies";
import { cn } from "@/lib/utils";

export function PaperDetailOutline<T extends DependencyDetail>({ nodes, renderDetail, summaryLabel, depth = 0 }: {
  nodes: PaperDetailNode<T>[];
  renderDetail: (item: T) => ReactNode;
  summaryLabel: (item: T) => string;
  depth?: number;
}) {
  return <ol role="list" className={cn("space-y-3 text-sm", depth > 0 && "mt-3", depth > 0 && depth <= 3 && "pl-4 sm:pl-6")}>
    {nodes.map(({ item, number, children }) => {
      const descendants = children.length ? <PaperDetailOutline nodes={children} renderDetail={renderDetail}
        summaryLabel={summaryLabel} depth={depth + 1} /> : null;
      return <li key={item.id}>
        <details open>
          <summary className={cn("cursor-pointer [overflow-wrap:anywhere]", depth === 0 ? "text-base font-semibold" : "font-medium")}>
            <span className="mr-2 tabular-nums text-muted-foreground">{number}</span> {summaryLabel(item)}
          </summary>
          <div className="mt-1 space-y-1 [overflow-wrap:anywhere]">{renderDetail(item)}</div>
          {descendants}
        </details>
      </li>;
    })}
  </ol>;
}
