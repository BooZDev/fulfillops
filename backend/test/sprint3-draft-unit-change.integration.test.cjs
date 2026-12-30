const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { after, test } = require("node:test");
const { setup } = require("./fulfillment-fixture.cjs");

const { get, login, makeAccount, patch, post, request, rows, stock } =
  setup(after);

const BOTTLES_PER_CASE = 24;

// Đơn nháp 10 thùng được tạo khi kho chưa có hàng.
async function draftOfTenCases() {
  const coordinator = await login("coordinator01");
  const key = randomUUID().replaceAll("-", "").slice(0, 12);
  const product = await post("/products", coordinator, {
    product_code: `unit-p-${key}`,
    name: "Nước suối kiểm thử, thùng 24 chai",
    unit: "thung",
    current_unit_price_vnd: "120000",
  });
  const warehouse = await post("/warehouses", coordinator, {
    warehouse_code: `unit-w-${key}`,
    name: "Kho kiểm thử",
    address: "Hà Nội",
  });
  const order = await post("/orders", coordinator, {
    order_code: `unit-o-${key}`,
    recipient_name: "Khách kiểm thử",
    recipient_phone: "0900000014",
    delivery_address: "Hà Nội",
    items: [{ product_id: product.id, quantity: 10 }],
  });
  return { coordinator, key, product, warehouse, order };
}

const setStock = ({ coordinator, product, warehouse }, quantity) =>
  request(`/warehouses/${warehouse.id}/inventory/${product.id}`, 200, {
    method: "PUT",
    session: coordinator,
    body: { quantity, reason: "Nhập kho kiểm thử" },
  });

// Sản phẩm đổi sang đếm theo chai, rồi 10 thùng (240 chai) về kho.
async function switchToBottles(context) {
  await patch(`/products/${context.product.id}`, context.coordinator, {
    unit: "chai",
    current_unit_price_vnd: "5000",
  });
  await setStock(context, 10 * BOTTLES_PER_CASE);
}

const confirm = ({ coordinator, order, warehouse }, status) =>
  post(
    `/orders/${order.id}/confirm`,
    coordinator,
    { warehouse_id: warehouse.id },
    status,
  );

const saveLine = ({ coordinator, order, product }, line, status = 200) =>
  patch(
    `/orders/${order.id}`,
    coordinator,
    {
      reason: "Nhập lại theo đơn vị mới",
      expected_version: order.version,
      items: [{ product_id: product.id, ...line }],
    },
    status,
  );

const quantities = async ({ warehouse, product }) => {
  const row = await stock(warehouse.id, product.id);
  return [row.quantity, row.reserved_quantity];
};

async function handOver({ coordinator, key, warehouse, order }) {
  const staff = await makeAccount("warehouse01");
  await patch(`/fulfillment/staff/${staff.id}`, coordinator, {
    warehouse_id: warehouse.id,
  });
  const [lot] = (await get(`/fulfillment?order_id=${order.id}`, coordinator))
    .items;
  const task = `/fulfillment/tasks/${lot.task.id}`;
  await patch(task, coordinator, { action: "assign", assignee_id: staff.id });
  await patch(task, staff, { action: "start" });
  await patch(task, staff, { action: "ready" });
  const [carrier] = await rows(
    "INSERT INTO carriers(code,name,active) VALUES($1,'Đối tác kiểm thử',true) RETURNING id",
    [`UNIT_${key.toUpperCase()}`],
  );
  const shipment = await request("/carrier-demo/shipments", 201, {
    method: "POST",
    session: coordinator,
    headers: { "Idempotency-Key": `unit-${randomUUID()}` },
    body: {
      allocation_id: lot.id,
      carrier_id: carrier.id,
      handover_due_at: new Date(Date.now() + 3_600_000).toISOString(),
    },
  });
  await request(`/carrier-demo/shipments/${shipment.id}/handover`, 200, {
    method: "POST",
    session: coordinator,
    body: {
      expected_version: shipment.version,
      evidence: "Biên bản bàn giao kiểm thử",
      lines: shipment.lines.map((line) => ({
        allocation_item_id: line.allocation_item_id,
        actual_quantity: line.quantity,
      })),
    },
  });
}

test("UC-14: đổi đơn vị tính khi đơn còn nháp thì chưa cho xác nhận và không giữ tồn", async () => {
  const context = await draftOfTenCases();
  await switchToBottles(context);

  const rejected = await confirm(context, 409);
  assert.equal(rejected.code, "ORDER_UNIT_CHANGED");
  assert.match(rejected.message, /thùng.*chai/);
  assert.deepEqual(await quantities(context), [240, 0]);
  const [{ status }] = await rows("SELECT status FROM orders WHERE id=$1", [
    context.order.id,
  ]);
  assert.equal(status, "DRAFT");
});

test("UC-15: đơn tính theo thùng, kho tính theo chai thì không báo đủ hàng", async () => {
  const context = await draftOfTenCases();
  await switchToBottles(context);

  const result = await get(
    `/orders/${context.order.id}/availability`,
    context.coordinator,
  );
  const warehouse = result.warehouses.find(
    (item) => item.warehouse_id === context.warehouse.id,
  );
  assert.equal(warehouse.status, "UNKNOWN");
  assert.equal(warehouse.items[0].current_unit, "chai");
  assert.equal(result.can_confirm, false);
});

test("UC-14, UC-21: nhập lại 240 chai thì xác nhận được và bàn giao xong kho còn 0", async () => {
  const context = await draftOfTenCases();
  await switchToBottles(context);

  const saved = await saveLine(context, { quantity: 240, unit: "chai" });
  assert.equal(saved.items[0].unit_snapshot, "chai");
  assert.equal(saved.items[0].unit_price_vnd_snapshot, "5000");
  assert.equal(saved.order_total_vnd, "1200000");

  await confirm(context, 200);
  assert.deepEqual(await quantities(context), [240, 240]);
  await handOver(context);
  assert.deepEqual(await quantities(context), [0, 0]);
});

test("UC-14: form mở từ trước khi đổi đơn vị không biến 10 thùng thành 10 chai", async () => {
  const context = await draftOfTenCases();
  await switchToBottles(context);

  const rejected = await saveLine(context, { quantity: 10, unit: "thung" }, 409);
  assert.equal(rejected.code, "ORDER_UNIT_CHANGED");
  const current = await get(`/orders/${context.order.id}`, context.coordinator);
  assert.deepEqual(
    [current.items[0].quantity, current.items[0].unit_snapshot, current.version],
    [10, "thung", context.order.version],
  );
});

test("AC-07.3: đơn đã xác nhận trước khi đổi đơn vị vẫn giữ snapshot và bàn giao được", async () => {
  const context = await draftOfTenCases();
  await setStock(context, 50);
  await confirm(context, 200);
  await patch(`/products/${context.product.id}`, context.coordinator, {
    unit: "chai",
    acknowledge_warnings: true,
  });

  await handOver(context);
  const current = await get(`/orders/${context.order.id}`, context.coordinator);
  assert.equal(current.items[0].unit_snapshot, "thung");
  assert.deepEqual(await quantities(context), [40, 0]);
});

test("UC-14: chỉ đổi tên và giá sản phẩm thì đơn nháp vẫn xác nhận bình thường", async () => {
  const context = await draftOfTenCases();
  await setStock(context, 50);
  await patch(`/products/${context.product.id}`, context.coordinator, {
    name: "Tên mới",
    current_unit_price_vnd: "130000",
  });

  await confirm(context, 200);
  assert.deepEqual(await quantities(context), [50, 10]);
});
