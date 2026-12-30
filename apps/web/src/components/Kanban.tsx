import {
  closestCenter,
  DndContext,
  DragOverlay,
  KeyboardCode,
  KeyboardSensor,
  MouseSensor,
  pointerWithin,
  rectIntersection,
  TouchSensor,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type KeyboardCoordinateGetter,
  type UniqueIdentifier,
} from "@dnd-kit/core";
import { arrayMove, SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { Plus } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { BoardCard, BoardColumn } from "../api";
import { cardsIn, COLUMNS } from "../ui";
import { Card } from "./Card";

const columnId = (key: BoardColumn) => `column-${key}`;
const isColumn = (id: UniqueIdentifier) => String(id).startsWith("column-");
const titleOf = (key: BoardColumn) => COLUMNS.find((c) => c.key === key)!.title;

/** Finds the column below the pointer, then the nearest card in that column. */
const findTarget: CollisionDetection = (args) => {
  const columns = args.droppableContainers.filter((d) => isColumn(d.id));
  const find = args.pointerCoordinates ? pointerWithin : rectIntersection;
  const hit = find({ ...args, droppableContainers: columns })[0];
  if (!hit) return [];
  const cards = args.droppableContainers.filter((d) => !isColumn(d.id) && columnId(d.data.current?.column) === hit.id);
  const near = closestCenter({ ...args, droppableContainers: cards });
  return near.length > 0 ? near : [hit];
};

/** The left and right keys go to the next column. The up and down keys move in the column. */
const moveWithKeys: KeyboardCoordinateGetter = (event, { currentCoordinates, context }) => {
  const down = { [KeyboardCode.Down]: 40, [KeyboardCode.Up]: -40 }[event.code];
  const side = { [KeyboardCode.Right]: 1, [KeyboardCode.Left]: -1 }[event.code];
  if (!down && !side) return;
  event.preventDefault();
  if (down) return { ...currentCoordinates, y: currentCoordinates.y + down };
  const at = COLUMNS.findIndex((c) => c.key === context.over?.data.current?.column);
  const next = COLUMNS[at + side!];
  const rect = next && context.droppableRects.get(columnId(next.key));
  return rect ? { x: rect.left + 6, y: currentCoordinates.y } : currentCoordinates;
};

interface KanbanProps {
  cards: BoardCard[];
  now: number;
  onOpen: (id: string) => void;
  onAdd: () => void;
  /** `before` is the card that comes after the dropped card. Without it, the card goes to the end. */
  onMove: (card: BoardCard, to: BoardColumn, before?: string) => void;
}

export function Kanban({ cards, now, onOpen, onAdd, onMove }: KanbanProps) {
  // The card that the user drags, and the column where it shows now.
  const [drag, setDrag] = useState<{ id: string; column: BoardColumn }>();
  const active = cards.find((c) => c.id === drag?.id);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    // On a touch screen, a short press starts the drag. A swipe still scrolls.
    useSensor(TouchSensor, { activationConstraint: { delay: 220, tolerance: 6 } }),
    // The Enter key opens the card, so only the Space key lifts it.
    useSensor(KeyboardSensor, {
      coordinateGetter: moveWithKeys,
      keyboardCodes: { start: [KeyboardCode.Space], cancel: [KeyboardCode.Esc], end: [KeyboardCode.Space, KeyboardCode.Enter] },
    }),
  );

  const inColumn = (key: BoardColumn) => {
    if (!active || !drag || drag.column === active.column) return cardsIn(key, cards);
    const others = cardsIn(key, cards).filter((c) => c !== active);
    return drag.column === key ? [...others, active] : others;
  };

  const onDragOver = ({ over }: DragOverEvent) => {
    const to = over?.data.current?.column as BoardColumn | undefined;
    if (active && drag && (to ?? active.column) !== drag.column) setDrag({ ...drag, column: to ?? active.column });
  };

  const onDragEnd = ({ over }: DragEndEvent) => {
    setDrag(undefined);
    const to = over?.data.current?.column as BoardColumn | undefined;
    if (!active || !to) return;
    const list = inColumn(to);
    const from = list.indexOf(active);
    const found = list.findIndex((c) => c.id === over!.id);
    const index = found < 0 ? from : found;
    if (active.column === to && index === from) return;
    onMove(active, to, arrayMove(list, from, index)[index + 1]?.id);
  };

  const say = (id: UniqueIdentifier) => cards.find((c) => c.id === id)?.title ?? "The task";
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={findTarget}
      onDragStart={({ active: a }) => {
        const card = cards.find((c) => c.id === a.id);
        if (card) setDrag({ id: card.id, column: card.column });
      }}
      onDragOver={onDragOver}
      onDragEnd={onDragEnd}
      onDragCancel={() => setDrag(undefined)}
      accessibility={{
        screenReaderInstructions: {
          draggable: "Press Space to lift the task. Use the arrow keys to move it. Press Space to drop it, or Escape to cancel.",
        },
        announcements: {
          onDragStart: ({ active: a }) => `You lifted ${say(a.id)}.`,
          onDragOver: ({ active: a, over }) =>
            over ? `${say(a.id)} is over ${titleOf(over.data.current?.column as BoardColumn)}.` : undefined,
          onDragEnd: ({ active: a, over }) =>
            over ? `You dropped ${say(a.id)} on ${titleOf(over.data.current?.column as BoardColumn)}.` : `${say(a.id)} did not move.`,
          onDragCancel: ({ active: a }) => `${say(a.id)} did not move.`,
        },
      }}
    >
      <div className={`board ${active ? "board-dragging" : ""}`}>
        {COLUMNS.map((c) => {
          const own = inColumn(c.key);
          return (
            <Column key={c.key} column={c.key} count={own.length} target={active !== undefined && drag?.column === c.key} onAdd={onAdd}>
              <SortableContext items={own.map((x) => x.id)} strategy={verticalListSortingStrategy}>
                {own.map((card) => (
                  <DraggableCard key={card.id} card={card} column={c.key} now={now} onOpen={() => onOpen(card.id)} />
                ))}
              </SortableContext>
              {own.length === 0 && <p className="column-note">{c.empty}</p>}
            </Column>
          );
        })}
      </div>
      <DragOverlay dropAnimation={{ duration: 160, easing: "cubic-bezier(0.23, 1, 0.32, 1)" }}>
        {active && (
          <div className="lifted">
            <Card card={active} now={now} />
          </div>
        )}
      </DragOverlay>
    </DndContext>
  );
}

function Column(props: { column: BoardColumn; count: number; target: boolean; onAdd: () => void; children: ReactNode }) {
  const { column, count, target, onAdd, children } = props;
  const { setNodeRef } = useDroppable({ id: columnId(column), data: { column } });
  return (
    <section ref={setNodeRef} className={`column ${target ? "column-target" : ""}`} aria-label={titleOf(column)}>
      <h2>
        <i className={`sign sign-${column}`} /> {titleOf(column)} <span>{count}</span>
        {column === "tonight" && (
          <button type="button" className="icon-button" aria-label="Add a task for tonight" title="Add a task (N)" onClick={onAdd}>
            <Plus size={14} />
          </button>
        )}
      </h2>
      <div className="column-cards">{children}</div>
    </section>
  );
}

function DraggableCard({ card, column, now, onOpen }: { card: BoardCard; column: BoardColumn; now: number; onOpen: () => void }) {
  const { setNodeRef, setActivatorNodeRef, listeners, attributes, transform, transition, isDragging } = useSortable({
    id: card.id,
    data: { column },
  });
  const { onKeyDown, ...pointer } = listeners ?? {};
  return (
    <div
      ref={setNodeRef}
      className={isDragging ? "slot" : undefined}
      style={{ transform: transform ? `translate3d(0, ${Math.round(transform.y)}px, 0)` : undefined, transition }}
      {...pointer}
    >
      <Card
        card={card}
        now={now}
        onOpen={onOpen}
        handle={{
          ref: setActivatorNodeRef,
          onKeyDown: onKeyDown as React.KeyboardEventHandler,
          "aria-describedby": attributes["aria-describedby"],
        }}
      />
    </div>
  );
}
