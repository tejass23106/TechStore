export type OrderState =
  | "PENDING"
  | "CONFIRMED"
  | "PROCESSING"
  | "SHIPPED"
  | "DELIVERED"
  | "CANCELLED";

export type PaymentState =
  | "PENDING"
  | "PAID"
  | "FAILED"
  | "REFUNDED";

const transitions: Record<OrderState, readonly OrderState[]> = {
  PENDING: ["CANCELLED"],
  CONFIRMED: ["PROCESSING"],
  PROCESSING: ["SHIPPED"],
  SHIPPED: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};

export function isAllowedOrderTransition(
  current: OrderState,
  next: OrderState,
  payment: PaymentState
) {
  if (current === next) {
    return true;
  }

  if (
    next === "CANCELLED" &&
    (current !== "PENDING" || payment === "PAID")
  ) {
    return false;
  }

  if (
    ["CONFIRMED", "PROCESSING", "SHIPPED", "DELIVERED"].includes(next) &&
    payment !== "PAID"
  ) {
    return false;
  }

  return transitions[current].includes(next);
}
