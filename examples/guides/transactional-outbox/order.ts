import { Actor, type EffectSuccessPayload } from "solid-objects"

type ShipmentArguments = { orderId: string; sku: string; quantity: number }
type ShipmentResult = { shipmentId: string }

export class Order extends Actor {
  static override readonly actorType = "Order"

  status: "new" | "placed" = "new"
  sku = ""
  quantity = 0
  shipmentRequestId: string | null = null
  shipmentId: string | null = null

  place({ sku, quantity }: { sku: string; quantity: number }): { status: "placed" } {
    if (this.status !== "new") {
      this.reject("order_already_placed", { message: `Order ${this.actorId} is already placed` })
    }
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      this.reject("invalid_quantity", { message: "The quantity must be a positive whole number" })
    }
    this.status = "placed"
    this.sku = sku
    this.quantity = quantity
    this.commitAction("save_order", { sku, quantity })
    const shipmentRequest = this.emit("request_shipment", {
      arguments: { orderId: this.actorId, sku, quantity },
      onSuccess: "shipmentStarted",
    })
    this.shipmentRequestId = shipmentRequest.id
    return { status: this.status }
  }

  shipmentStarted({ result }: EffectSuccessPayload<ShipmentArguments, ShipmentResult>): void {
    this.shipmentId = result.shipmentId
  }
}
