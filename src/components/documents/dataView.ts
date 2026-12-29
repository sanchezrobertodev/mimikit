import type { TreeItem } from "./parseData";

export function treeRows(root: TreeItem, closed: Set<number>, search: string) {
  const output: { item: TreeItem; depth: number }[] = [];
  function visit(item: TreeItem, depth: number) {
    const index = output.length;
    output.push({ item, depth });
    if (item.children && (search || !closed.has(item.path))) {
      for (const child of item.children) visit(child, depth + 1);
    }
    if (search && output.length === index + 1 && !(item.key + " " + item.value).toLowerCase().includes(search)) output.pop();
  }
  visit(root, 0);
  return output;
}

export type Sort = { column: number; ascending: boolean };
const collator = new Intl.Collator(undefined, { numeric: true });
export function tableRows(rows: string[][], search: string, sort?: Sort) {
  const list = rows.slice(1).filter((row) => !search || row.some((c) => c.toLowerCase().includes(search)));
  if (!sort) return list;
  return list.sort((a, b) => {
    const x = a[sort.column] ?? "";
    const y = b[sort.column] ?? "";
    const numeric = x.trim() && y.trim() && Number.isFinite(Number(x)) && Number.isFinite(Number(y));
    return (sort.ascending ? 1 : -1) * (numeric ? Number(x) - Number(y) : collator.compare(x, y));
  });
}
