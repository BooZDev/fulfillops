import { apiError } from "../auth/api-error";
import type { ProductUnit } from "./orders.types";

export const UNIT_LABELS: Record<ProductUnit, string> = {
  cai: "cái",
  hop: "hộp",
  thung: "thùng",
  chai: "chai",
  tui: "túi",
  goi: "gói",
};

export function orderUnitChanged(
  product: { id: string; productCode: string; unit: ProductUnit },
  orderUnit: ProductUnit,
) {
  const from = UNIT_LABELS[orderUnit];
  const to = UNIT_LABELS[product.unit];
  return apiError(
    409,
    "ORDER_UNIT_CHANGED",
    `Sản phẩm ${product.productCode} đã đổi đơn vị tính từ ${from} sang ${to}. Tải lại trang, mở Sửa đơn và nhập lại số lượng theo ${to}.`,
    [{ product_id: product.id, order_unit: orderUnit, current_unit: product.unit }],
  );
}
