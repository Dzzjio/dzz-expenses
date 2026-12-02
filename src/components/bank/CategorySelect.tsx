import { useMemo } from "react";

import type { CategoryWithMain } from "@/lib/expenses";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const Dot = ({ color }: { color: string }) => (
  <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />
);

/** Compact category picker grouped by main category, as in the expense dialog. */
export function CategorySelect({
  categories,
  value,
  onChange,
  className,
}: {
  categories: CategoryWithMain[];
  value: string | null;
  onChange: (id: string) => void;
  className?: string;
}) {
  const grouped = useMemo(() => {
    const map = new Map<string, { name: string; color: string; items: CategoryWithMain[] }>();
    for (const c of categories) {
      const cur = map.get(c.main_category_id) ?? {
        name: c.main_category?.name ?? "Ungrouped",
        color: c.main_category?.color ?? "#1f2937",
        items: [],
      };
      cur.items.push(c);
      map.set(c.main_category_id, cur);
    }
    return Array.from(map.entries()).sort((a, b) => a[1].name.localeCompare(b[1].name));
  }, [categories]);

  return (
    <Select value={value ?? ""} onValueChange={onChange}>
      <SelectTrigger className={className} aria-label="Category">
        <SelectValue placeholder="Pick category" />
      </SelectTrigger>
      <SelectContent>
        {grouped.map(([mid, g]) => (
          <SelectGroup key={mid}>
            <SelectLabel className="flex items-center gap-2">
              <Dot color={g.color} />
              {g.name}
            </SelectLabel>
            {g.items.map((c) => (
              <SelectItem key={c.id} value={c.id}>
                <span className="flex items-center gap-2">
                  <Dot color={c.color} />
                  {c.name}
                </span>
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectContent>
    </Select>
  );
}
