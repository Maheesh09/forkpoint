import { useQuery } from "@tanstack/react-query";

export function Products() {
  const { data } = useQuery({ queryKey: ["products"], queryFn: () => fetch("/api/products").then((r) => r.json()) });
  return <ul>{data?.map((p: { id: string; name: string }) => <li key={p.id}>{p.name}</li>)}</ul>;
}
