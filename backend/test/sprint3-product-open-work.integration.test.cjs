const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { after, test } = require("node:test");
const { setup } = require("./fulfillment-fixture.cjs");

const { get, login, makeAccount, patch, post, request, rows, send, stock } =
  setup(after);

const hoursFromNow = (hours) =>
  new Date(Date.now() + hours * 3_600_000).toISOString();

async function preparedOrder(quantity) {
  const coordinator = await login("coordinator01");
  const staff = await makeAccount("warehouse01");
  const key = randomUUID().replaceAll("-", "").slice(0, 12);
  const product = await post("/products", coordinator, {
    product_code: `open-work-p-${key}`,
    name: "Sản phẩm kiểm thử",
    unit: "cai",
    current_unit_price_vnd: "1000",
  });
  const warehouse = await post("/warehouses", coordinator, {
    warehouse_code: `open-work-w-${key}`,
    name: "Kho kiểm thử",
    address: "Hà Nội",
  });
  await request(`/warehouses/${warehouse.id}/inventory/${product.id}`, 200, {
    method: "PUT",
    session: coordinator,
    body: { quantity, reason: "Khởi tạo tồn kiểm thử" },
  });
  await patch(`/fulfillment/staff/${staff.id}`, coordinator, {
    warehouse_id: warehouse.id,
  });
  const [carrier] = await rows(
    "INSERT INTO carriers(code,name,active) VALUES($1,'Đối tác kiểm thử',true) RETURNING id",
    [`OPEN-WORK_${key.toUpperCase()}`],
  );
  const order = await post("/orders", coordinator, {
    order_code: `open-work-o-${key}`,
    recipient_name: "Khách kiểm thử",
    recipient_phone: "0900000024",
    delivery_address: "Hà Nội",
    expected_delivery_at: hoursFromNow(5),
    items: [{ product_id: product.id, quantity }],
  });
  await post(
    `/orders/${order.id}/confirm`,
    coordinator,
    { warehouse_id: warehouse.id },
    200,
  );
  return { coordinator, staff, product, warehouse, carrier, order };
}

async function readyLot({ coordinator, staff, order }) {
  const lots = (await get(`/fulfillment?order_id=${order.id}`, coordinator))
    .items;
  const lot = lots.find((item) => item.task.status === "PENDING");
  const task = `/fulfillment/tasks/${lot.task.id}`;
  await patch(task, coordinator, { action: "assign", assignee_id: staff.id });
  await patch(task, staff, { action: "start" });
  await patch(task, staff, { action: "ready" });
  return lot;
}

function createShipment({ coordinator, carrier }, lot, handoverDueAt) {
  return send("/carrier-demo/shipments", {
    method: "POST",
    session: coordinator,
    headers: { "Idempotency-Key": `open-work-${randomUUID()}` },
    body: {
      allocation_id: lot.id,
      carrier_id: carrier.id,
      handover_due_at: handoverDueAt,
    },
  });
}

async function handover({ coordinator }, shipment) {
  return request(`/carrier-demo/shipments/${shipment.id}/handover`, 200, {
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

async function recordResult({ coordinator }, shipment, delivered) {
  const [line] = shipment.lines;
  return request(`/reconciliation/shipments/${shipment.id}/results`, 201, {
    method: "POST",
    session: coordinator,
    headers: { "Idempotency-Key": `open-work-${randomUUID()}` },
    body: {
      lines: [
        {
          allocation_item_id: line.allocation_item_id,
          delivered_quantity: delivered,
          ...(delivered < line.quantity ? { reason: "Khách nhận thiếu" } : {}),
        },
      ],
    },
  });
}

const deactivate = ({ coordinator, product }, status, body = {}) =>
  patch(
    `/products/${product.id}`,
    coordinator,
    { active: false, ...body },
    status,
  );

async function handedOverOrder(quantity) {
  const context = await preparedOrder(quantity);
  const lot = await readyLot(context);
  const created = await createShipment(context, lot, hoursFromNow(1));
  assert.equal(created.status, 201, JSON.stringify(created.data));
  await handover(context, created.data);
  const left = await stock(context.warehouse.id, context.product.id);
  assert.deepEqual([left.quantity, left.reserved_quantity], [0, 0]);
  return { context, shipment: created.data };
}

test("AC-07.4: ngừng sản phẩm hết tồn nhưng còn lô đang giao phải xác nhận cảnh báo", async () => {
  const { context } = await handedOverOrder(5);
  const path = `/products/${context.product.id}`;

  const warning = await deactivate(context, 409);
  assert.equal(warning.code, "CATALOG_CONFIRMATION_REQUIRED");
  assert.equal((await get(path, context.coordinator)).active, true);

  await deactivate(context, 200, { acknowledge_warnings: true });
  assert.equal((await get(path, context.coordinator)).active, false);
});

test("AC-07.4: sản phẩm đã giao đủ và hết tồn thì ngừng ngay, không cảnh báo", async () => {
  const { context, shipment } = await handedOverOrder(5);
  await recordResult(context, shipment, 5);

  assert.equal((await deactivate(context, 200)).active, false);
});

test("AC-07.4: đơn đã đóng giao thiếu không còn làm phát cảnh báo khi ngừng sản phẩm", async () => {
  const { context, shipment } = await handedOverOrder(5);
  await recordResult(context, shipment, 2);
  assert.equal(
    (await deactivate(context, 409)).code,
    "CATALOG_CONFIRMATION_REQUIRED",
  );
  await post(
    `/reconciliation/orders/${context.order.id}/close-short`,
    context.coordinator,
    {
      reason: "Khách không nhận phần còn lại",
      losses: [
        {
          allocation_item_id: shipment.lines[0].allocation_item_id,
          quantity: 3,
          reason: "Thất lạc khi giao",
          evidence: "BB-KIEM-THU",
        },
      ],
    },
  );

  assert.equal((await deactivate(context, 200)).active, false);
});
