import { useState } from "react";
import { Sparkles, Square } from "lucide-react";
import type { StitchState, StitchStore } from "./stitchStore";

const GRADES = Array.from({ length: 12 }, (_, index) => String(index + 1));
const SUBJECTS = [
  { value: "science", label: "Science" },
  { value: "mathematics", label: "Mathematics" },
  { value: "social", label: "Social Studies" },
];

const FIELD =
  "w-full px-3 py-2.5 text-sm border border-gray-300 rounded-lg bg-white text-gray-900 placeholder-gray-400 focus:outline-none focus:border-orange-400 focus:ring-2 focus:ring-orange-200";

export default function LessonForm({ store, state }: { store: StitchStore; state: StitchState }) {
  const { form, phase, think } = state;
  const busy = phase !== "idle";
  const [typingSubject, setTypingSubject] = useState(false);
  const otherSubject = typingSubject || !SUBJECTS.some(({ value }) => value === form.subject);
  // A lesson from the history may have a level of its own.
  const grades = GRADES.includes(form.grade) ? GRADES : [form.grade, ...GRADES];

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void store.generate();
      }}
    >
      <label className="block">
        <span className="block mb-1.5 text-sm font-medium text-gray-700">Topic</span>
        <input
          className={FIELD}
          value={form.topic}
          maxLength={500}
          placeholder="Photosynthesis, quadratic equations…"
          onFocus={() => void store.warm()}
          onChange={(event) => store.setForm({ topic: event.target.value })}
        />
      </label>

      <div className="grid grid-cols-2 gap-3">
        <label className="block">
          <span className="block mb-1.5 text-sm font-medium text-gray-700">Class</span>
          <select className={FIELD} value={form.grade} onChange={(event) => store.setForm({ grade: event.target.value })}>
            {grades.map((grade) => (
              <option key={grade} value={grade}>
                {/^\d+$/.test(grade) ? `Class ${grade}` : grade}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="block mb-1.5 text-sm font-medium text-gray-700">Subject</span>
          <select
            className={FIELD}
            value={otherSubject ? "other" : form.subject}
            onChange={({ target: { value } }) => {
              setTypingSubject(value === "other");
              store.setForm({ subject: value === "other" ? "" : value });
            }}
          >
            {SUBJECTS.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
            <option value="other">Other…</option>
          </select>
        </label>
      </div>
      {otherSubject && (
        <input
          className={FIELD}
          aria-label="Subject name"
          placeholder="Subject name"
          maxLength={100}
          value={form.subject}
          onChange={(event) => store.setForm({ subject: event.target.value })}
        />
      )}

      <label className="flex items-start gap-2.5 text-sm text-gray-700">
        <input
          type="checkbox"
          className="mt-0.5 accent-orange-500"
          checked={think}
          onChange={(event) => store.setThink(event.target.checked)}
        />
        <span>
          Think before writing
          <span className="block text-xs text-gray-500">Slower. Can help with hard topics.</span>
        </span>
      </label>

      {/* The keys stop React turning Stop into the submit button while the click is still going on. */}
      {busy ? (
        <button
          key="stop"
          type="button"
          // The second half of a double click on "Write lesson" is not a wish to stop.
          onClick={(event) => event.detail < 2 && store.stop()}
          className="w-full flex items-center justify-center gap-2 px-4 py-3 rounded-lg font-semibold border border-gray-300 bg-white text-gray-800 hover:bg-gray-50"
        >
          <Square className="w-4 h-4" /> Stop
        </button>
      ) : (
        <button
          key="write"
          type="submit"
          disabled={!form.topic.trim() || !form.subject.trim()}
          className="w-full flex items-center justify-center gap-2 px-4 py-3 rounded-lg font-semibold bg-orange-500 text-white hover:bg-orange-600 disabled:bg-gray-200 disabled:text-gray-500 disabled:cursor-not-allowed"
        >
          <Sparkles className="w-4 h-4" /> Write lesson
        </button>
      )}
    </form>
  );
}
