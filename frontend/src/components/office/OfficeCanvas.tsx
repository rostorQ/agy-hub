import { useEffect, useRef, useState } from "react";
import { Database, Link2, Plus, X } from "lucide-react";
import { OfficeAgent, OfficeAgentStatus, OfficeEdge } from "../../lib/officeApi";
import { AgentLogo } from "./AgentLogo";
import { DeskIcon } from "./DeskIcon";

interface OfficeCanvasProps {
  agents: OfficeAgent[];
  edges: OfficeEdge[];
  selectedAgentId: string | null;
  onSelectAgent: (id: string | null) => void;
  onMoveAgent: (id: string, posX: number, posY: number) => void;
  onRemoveAgent: (id: string) => void;
  onConnectEdge: (sourceId: string, targetId: string) => void;
  onRemoveEdge: (edgeId: string) => void;
  onOpenAddAgent: (posX: number, posY: number) => void;
  onOpenDbBridge?: (agent: OfficeAgent) => void;
}

const EXTERNAL_BRIDGE_KEYS = new Set([
  "pickle",
  "adotall",
  "adot_all",
  "eumcube",
  "eum_cube",
  "instinct",
  "bird",
  "muse",
  "manus",
]);

const NODE_W = 192;
const NODE_H = 108;

const STATUS_META: Record<OfficeAgentStatus, { dot: string; border: string; label: string }> = {
  idle: { dot: "#94A3B8", border: "#CBD5E1", label: "대기" },
  working: { dot: "#0D9488", border: "#0D9488", label: "작업 중" },
  "input-required": { dot: "#D97706", border: "#D97706", label: "결재 대기" },
  paused: { dot: "#64748B", border: "#CBD5E1", label: "일시중지" },
  failed: { dot: "#DC2626", border: "#DC2626", label: "실패" },
};

export function OfficeCanvas({
  agents,
  edges,
  selectedAgentId,
  onSelectAgent,
  onMoveAgent,
  onRemoveAgent,
  onConnectEdge,
  onRemoveEdge,
  onOpenAddAgent,
  onOpenDbBridge,
}: OfficeCanvasProps) {
  const [dragging, setDragging] = useState<{
    id: string;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
    curX: number;
    curY: number;
  } | null>(null);

  const [connectingFrom, setConnectingFrom] = useState<string | null>(null);

  useEffect(() => {
    if (!connectingFrom) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setConnectingFrom(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [connectingFrom]);
  const canvasRef = useRef<HTMLDivElement | null>(null);

  const getPos = (a: OfficeAgent) => {
    if (dragging && dragging.id === a.id) {
      return { x: dragging.curX, y: dragging.curY };
    }
    return { x: a.pos_x, y: a.pos_y };
  };

  // Compute empty "+ 에이전트 추가" slot on a clean 3-column grid without overlapping existing nodes
  const isOccupied = (x: number, y: number) =>
    agents.some(
      (a) => Math.abs(a.pos_x - x) < NODE_W + 24 && Math.abs(a.pos_y - y) < NODE_H + 24
    );
  let slotX = 48;
  let slotY = 72;
  for (let i = 0; i < agents.length + 12; i += 1) {
    const cx = 48 + (i % 3) * 312;
    const cy = 72 + Math.floor(i / 3) * 184;
    if (!isOccupied(cx, cy)) {
      slotX = cx;
      slotY = cy;
      break;
    }
  }
  const maxRight = Math.max(
    slotX + NODE_W,
    ...agents.map((a) => a.pos_x + NODE_W)
  );
  const canvasWidth = Math.max(912, maxRight + 48);
  const canvasHeight = Math.max(
    420,
    slotY + NODE_H + 64,
    ...agents.map((a) => a.pos_y + NODE_H + 64)
  );

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    const dx = e.clientX - dragging.startClientX;
    const dy = e.clientY - dragging.startClientY;
    const nextX = Math.max(16, Math.round((dragging.origX + dx) / 8) * 8);
    const nextY = Math.max(16, Math.round((dragging.origY + dy) / 8) * 8);
    setDragging((prev) => (prev ? { ...prev, curX: nextX, curY: nextY } : null));
  };

  const handlePointerUp = () => {
    if (!dragging) return;
    const { id, origX, origY, curX, curY } = dragging;
    setDragging(null);
    if (curX !== origX || curY !== origY) {
      onMoveAgent(id, curX, curY);
    }
  };

  const agentMap = new Map(agents.map((a) => [a.id, a]));

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-[#0D9488]" /> 작업 중
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-[#D97706]" /> 결재 대기
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-[#94A3B8]" /> 대기
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-[#DC2626]" /> 실패
          </span>
        </div>
        <div className="flex items-center gap-2">
          {connectingFrom ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-50 px-2.5 py-1 text-xs font-medium text-[#2563EB]">
              <Link2 className="h-3.5 w-3.5" />
              연결할 대상 에이전트의 좌측 핸들을 클릭하세요
              <button
                type="button"
                onClick={() => setConnectingFrom(null)}
                className="ml-1 rounded px-1 text-slate-500 hover:bg-blue-100 hover:text-slate-800"
              >
                취소
              </button>
            </span>
          ) : (
            <span className="text-slate-500">
              노드 드래그로 배치 · 우측 파란 핸들 클릭 후 좌측 핸들로 점선 핸드오프 연결
            </span>
          )}
        </div>
      </div>

      <div className="max-h-[calc(100dvh-16rem)] overflow-auto rounded-2xl border border-slate-200 shadow-inner">
        <div
          ref={canvasRef}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={handlePointerUp}
          onClick={() => {
            if (!dragging) onSelectAgent(null);
          }}
          className="relative select-none"
          style={{
            minWidth: "100%",
            width: canvasWidth,
            height: canvasHeight,
            backgroundColor: "#FAF9F5",
            backgroundImage: "radial-gradient(#CBD5E1 1px, transparent 1px)",
            backgroundSize: "16px 16px",
          }}
        >
          {/* Dotted A2A handoff edges */}
          <svg
            width={canvasWidth}
            height={canvasHeight}
            className="pointer-events-none absolute inset-0"
          >
            {edges.map((edge) => {
              const src = agentMap.get(edge.source_id);
              const tgt = agentMap.get(edge.target_id);
              if (!src || !tgt) return null;
              const p1 = getPos(src);
              const p2 = getPos(tgt);
              const x1 = p1.x + NODE_W;
              const y1 = p1.y + NODE_H / 2;
              const x2 = p2.x;
              const y2 = p2.y + NODE_H / 2;
              const dx = Math.max(40, Math.abs(x2 - x1) * 0.45);
              const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
              const active =
                selectedAgentId === src.id ||
                selectedAgentId === tgt.id ||
                src.status === "working" ||
                tgt.status === "working";
              return (
                <g key={edge.id}>
                  <path
                    d={d}
                    fill="none"
                    stroke={active ? "#2563EB" : "#94A3B8"}
                    strokeWidth={active ? 1.8 : 1.4}
                    strokeDasharray="4 4"
                  />
                  <circle cx={x2} cy={y2} r={3} fill={active ? "#2563EB" : "#94A3B8"} />
                </g>
              );
            })}
          </svg>

          {/* Edge midpoint labels & delete buttons */}
          {edges.map((edge) => {
            const src = agentMap.get(edge.source_id);
            const tgt = agentMap.get(edge.target_id);
            if (!src || !tgt) return null;
            const p1 = getPos(src);
            const p2 = getPos(tgt);
            const mx = (p1.x + NODE_W + p2.x) / 2;
            const my = (p1.y + p2.y + NODE_H) / 2;
            return (
              <div
                key={`lbl_${edge.id}`}
                style={{ left: mx, top: my - 18, transform: "translate(-50%, -50%)" }}
                className="absolute z-30 inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white/95 px-2 py-0.5 text-[11px] font-medium text-slate-600 shadow-sm"
              >
                <span>{edge.label || "handoff"}</span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onRemoveEdge(edge.id);
                  }}
                  title="핸드오프 연결 제거"
                  className="text-slate-400 hover:text-rose-600"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            );
          })}

          {/* Flat 2D Desk Agent Nodes */}
          {agents.map((agent) => {
            const pos = getPos(agent);
            const meta = STATUS_META[agent.status] || STATUS_META.idle;
            const isSelected = selectedAgentId === agent.id;
            const isConnectTarget = connectingFrom !== null && connectingFrom !== agent.id;
            return (
              <div
                key={agent.id}
                onClick={(e) => {
                  e.stopPropagation();
                  if (isConnectTarget && connectingFrom) {
                    onConnectEdge(connectingFrom, agent.id);
                    setConnectingFrom(null);
                    return;
                  }
                  onSelectAgent(agent.id);
                }}
                onPointerDown={(e) => {
                  if ((e.target as HTMLElement).closest("button")) return;
                  e.stopPropagation();
                  try {
                    e.currentTarget.setPointerCapture(e.pointerId);
                  } catch {
                    // ignore
                  }
                  setDragging({
                    id: agent.id,
                    startClientX: e.clientX,
                    startClientY: e.clientY,
                    origX: agent.pos_x,
                    origY: agent.pos_y,
                    curX: agent.pos_x,
                    curY: agent.pos_y,
                  });
                }}
                style={{
                  left: pos.x,
                  top: pos.y,
                  width: NODE_W,
                  minHeight: NODE_H,
                  borderColor: isSelected ? "#2563EB" : meta.border,
                  opacity: agent.enabled ? 1 : 0.55,
                  touchAction: "none",
                }}
                className={`absolute z-20 cursor-grab rounded-xl border bg-white p-3 text-[#0F172A] shadow-sm transition-shadow active:cursor-grabbing ${
                  isSelected ? "ring-2 ring-[#2563EB]/25" : "hover:shadow-md"
                } ${isConnectTarget ? "ring-2 ring-dashed ring-[#2563EB]" : ""}`}
              >
                {/* Remove button */}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onRemoveAgent(agent.id);
                  }}
                  aria-label="에이전트 제거"
                  title="오피스에서 제거"
                  className="absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded text-slate-400 hover:bg-slate-100 hover:text-slate-800"
                >
                  <X className="h-3.5 w-3.5" />
                </button>

                {/* Target handle (left) */}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (connectingFrom && connectingFrom !== agent.id) {
                      onConnectEdge(connectingFrom, agent.id);
                      setConnectingFrom(null);
                    }
                  }}
                  title="핸드오프 수신 핸들"
                  className={`absolute -left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 rounded-full border-2 border-white transition ${
                    isConnectTarget ? "scale-125 bg-[#2563EB]" : "bg-slate-400 hover:bg-[#2563EB]"
                  }`}
                />

                {/* Source handle (right) */}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setConnectingFrom((prev) => (prev === agent.id ? null : agent.id));
                  }}
                  title="핸드오프 발신 핸들 (클릭 후 대상 좌측 핸들 클릭)"
                  className={`absolute -right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 rounded-full border-2 border-white transition ${
                    connectingFrom === agent.id ? "scale-125 bg-[#0D9488]" : "bg-[#2563EB] hover:scale-110"
                  }`}
                />

                <div className="mb-1.5 flex items-center gap-2 pr-5">
                  <AgentLogo
                    presetKey={agent.preset_key}
                    connType={agent.conn_type}
                    endpoint={agent.endpoint}
                    name={agent.name}
                    size="md"
                  />
                  <DeskIcon className="h-5 w-10 text-[#334155]/75" />
                </div>

                <div className="flex items-center gap-1.5 pr-4 text-sm font-semibold">
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ backgroundColor: meta.dot }}
                    title={meta.label}
                  />
                  <span className="truncate">{agent.name}</span>
                </div>

                <div className="mt-1 flex items-center justify-between gap-1 text-xs text-[#475569]">
                  <span className="truncate">{agent.role}</span>
                  <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-700">
                    {agent.conn_type}
                  </span>
                </div>

                {agent.endpoint && (
                  <p className="mt-1 truncate font-mono text-[10px] text-slate-400" title={agent.endpoint}>
                    {agent.endpoint}
                  </p>
                )}

                {(agent.conn_type === "DB브릿지" ||
                  agent.conn_type === "이메일브릿지" ||
                  agent.conn_type === "브릿지" ||
                  agent.conn_type === "커넥터" ||
                  EXTERNAL_BRIDGE_KEYS.has((agent.preset_key || "").toLowerCase())) && (
                  <div className="mt-2 flex items-center gap-1 border-t border-slate-100 pt-1.5">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenDbBridge?.(agent);
                      }}
                      className={`inline-flex flex-1 items-center justify-center gap-1 rounded-md border px-2 py-1 text-[10px] font-semibold ${
                        agent.conn_type === "이메일브릿지"
                          ? "border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100"
                          : "border-blue-200 bg-blue-50 text-[#2563EB] hover:bg-blue-100"
                      }`}
                    >
                      <Database className="h-2.5 w-2.5" />
                      {agent.conn_type === "이메일브릿지" ? "이메일·DB 브릿지" : "DB 브릿지 조회"}
                    </button>
                  </div>
                )}
              </div>
            );
          })}

          {/* Dotted "+ 에이전트 추가" Empty Slot Node */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenAddAgent(slotX, slotY);
            }}
            style={{ left: slotX, top: slotY, width: NODE_W, height: NODE_H }}
            className="absolute z-10 flex flex-col items-center justify-center gap-1.5 rounded-xl border-[1.5px] border-dashed border-slate-400 bg-transparent text-xs font-medium text-slate-600 transition hover:border-[#2563EB] hover:bg-white/70 hover:text-[#2563EB]"
          >
            <Plus className="h-4 w-4" />
            <span>+ 에이전트 추가</span>
          </button>
        </div>
      </div>
    </div>
  );
}
