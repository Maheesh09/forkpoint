export function CartSummary({ cart }: { cart: { id: string; qty: number }[] }) {
  return <p>{cart.length} items</p>;
}
