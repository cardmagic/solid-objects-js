export type ShipmentRequest = {
  idempotencyKey: string
  orderId: string
  sku: string
  quantity: number
}

export type ShippingProvider = {
  ship(request: ShipmentRequest): Promise<{ shipmentId: string }>
}

type Shipment = { shipmentId: string; orderId: string; sku: string; quantity: number }

export class LocalShippingProvider implements ShippingProvider {
  readonly calls: string[] = []
  readonly shipments = new Map<string, Shipment>()
  #repliesToLose = 0

  loseNextReply(): void {
    this.#repliesToLose += 1
  }

  async ship({ idempotencyKey, orderId, sku, quantity }: ShipmentRequest) {
    this.calls.push(idempotencyKey)
    const shipment = this.shipments.get(idempotencyKey) ?? {
      shipmentId: `shipment-${this.shipments.size + 1}`,
      orderId,
      sku,
      quantity,
    }
    this.shipments.set(idempotencyKey, shipment)
    if (this.#repliesToLose === 0) return { shipmentId: shipment.shipmentId }
    this.#repliesToLose -= 1
    throw new Error("the reply from the provider was lost")
  }
}
