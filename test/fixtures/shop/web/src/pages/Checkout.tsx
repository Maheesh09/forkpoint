import { useMutation } from "@tanstack/react-query";
import { CartSummary } from "../components/CartSummary";

export function Checkout({ cart }: { cart: { id: string; qty: number }[] }) {
  const placeOrder = useMutation({
    mutationFn: () =>
      fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items: cart }),
      }).then((r) => r.json()),
  });

  return (
    <section>
      <CartSummary cart={cart} />
      <button onClick={() => placeOrder.mutate()} disabled={placeOrder.isPending}>
        Place order
      </button>
      {placeOrder.data && <p>Order {placeOrder.data.id} confirmed</p>}
    </section>
  );
}
