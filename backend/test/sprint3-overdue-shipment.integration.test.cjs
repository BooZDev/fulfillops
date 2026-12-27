const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { after, test } = require("node:test");
const { setup } = require("./fulfillment-fixture.cjs");

const { get, login, makeAccount, patch, post, request, rows, send } =
  setup(after);

const hoursFromNow = (hours) =>
  new Date(Date.now() + hours * 3_600_000).toISOString();

async function preparedOrder(quantity) {
  const coordinator = await login("coordinator01");
  const staff = await makeAccount("warehouse01");
  const key = randomUUID().replaceAll("-", "").slice(0, 12);
  const product = await post("/products", coordinator, {
    product_code: `overdue-p-${key}`,
    name: "Sản phẩm kiểm thử",
    unit: "cai",
    current_unit_price_vnd: "1000",
  });
  const warehouse = await post("/warehouses", coordinator, {
    warehouse_code: `overdue-w-${key}`,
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
    [`OVERDUE_${key.toUpperCase()}`],
  );
  const order = await post("/orders", coordinator, {
    order_code: `overdue-o-${key}`,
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
    headers: { "Idempotency-Key": `overdue-${randomUUID()}` },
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
    headers: { "Idempotency-Key": `overdue-${randomUUID()}` },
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

const makeOverdue = (order) =>
  rows(
    "UPDATE orders SET expected_delivery_at = now() - interval '1 hour' WHERE id = $1",
    [order.id],
  );

test("AC-24.2: lô đầu tiên của đơn đã quá hạn giao vẫn lập vận đơn và bàn giao được", async () => {
  const context = await preparedOrder(5);
  const lot = await readyLot(context);
  await makeOverdue(context.order);

  const created = await createShipment(context, lot, hoursFromNow(1));

  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal((await handover(context, created.data)).status, "HANDED_OVER");
});

test("AC-24.2: lô giao bù của đơn đã quá hạn giao vẫn lập được vận đơn", async () => {
  const context = await preparedOrder(5);
  const { coordinator, staff, warehouse, order } = context;
  const lot = await readyLot(context);
  const first = await createShipment(context, lot, hoursFromNow(1));
  assert.equal(first.status, 201, JSON.stringify(first.data));
  await handover(context, first.data);
  const result = await recordResult(context, first.data, 2);
  await request("/reconciliation/returns", 201, {
    method: "POST",
    session: staff,
    headers: { "Idempotency-Key": `overdue-${randomUUID()}` },
    body: {
      delivery_attempt_id: result.delivery_attempt_id,
      lines: [
        {
          allocation_item_id: first.data.lines[0].allocation_item_id,
          eligible_quantity: 3,
          damaged_quantity: 0,
        },
      ],
    },
  });
  await makeOverdue(order);
  await post(`/reconciliation/orders/${order.id}/supplements`, coordinator, {
    warehouse_id: warehouse.id,
    reason: "Khách đồng ý nhận bù",
    lines: [{ order_item_id: order.items[0].id, quantity: 3 }],
  });
  const supplement = await readyLot(context);

  const created = await createShipment(context, supplement, hoursFromNow(1));

  assert.equal(created.status, 201, JSON.stringify(created.data));
});

test("AC-24.2: vận đơn nháp của đơn đã quá hạn giao vẫn dời được hạn bàn giao", async () => {
  const context = await preparedOrder(5);
  const lot = await readyLot(context);
  const draft = await createShipment(context, lot, hoursFromNow(1));
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  await makeOverdue(context.order);

  const due = hoursFromNow(2);
  const moved = await send(`/carrier-demo/shipments/${draft.data.id}`, {
    method: "PATCH",
    session: context.coordinator,
    body: {
      expected_version: draft.data.version,
      handover_due_at: due,
      reason: "Đơn trễ, hẹn lại đối tác",
    },
  });

  assert.equal(moved.status, 200, JSON.stringify(moved.data));
  assert.equal(moved.data.handover_due_at, due);
});

test("Hạn bàn giao vẫn bị chặn khi ở quá khứ hoặc sau hạn giao của đơn còn hạn", async () => {
  const context = await preparedOrder(5);
  const lot = await readyLot(context);

  const late = await createShipment(context, lot, hoursFromNow(6));
  assert.equal(late.status, 409);
  assert.equal(late.data.code, "INVALID_HANDOVER_DEADLINE");

  await makeOverdue(context.order);
  const past = await createShipment(context, lot, hoursFromNow(-2));
  assert.equal(past.status, 409);
  assert.equal(past.data.code, "HANDOVER_BUSINESS_DATE_PASSED");
});
