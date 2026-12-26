import { type Document } from "mongodb";

export type InventoryRange = { startDate: Date; endDate: Date };

export type RentalAllocation = InventoryRange & {
  equipmentId: string;
  quantity: number;
};

export const bookingCollection = "bookings";
export const holdCollection = "checkoutHolds";

export function consumingHold(now: Date) {
  return {
    $or: [
      { status: "active", expiresAt: { $gt: now } },
      { status: "processing" },
    ],
  };
}

export const liveBooking = { status: "confirmed" } as const;

export function availabilityStages(
  { startDate, endDate }: InventoryRange,
  now: Date,
): Document[] {
  // Clip arrivals at the range start. Departures occur on the day after the inclusive end.
  // Apply departures first at each date so that back-to-back allocations use the same stock.
  const overlap = {
    startDate: { $lte: endDate },
    endDate: { $gte: startDate },
  };
  const events = {
    _id: 0,
    events: [
      { date: { $max: ["$startDate", startDate] }, delta: "$quantity" },
      {
        date: { $dateAdd: { startDate: "$endDate", unit: "day", amount: 1 } },
        delta: { $multiply: ["$quantity", -1] },
      },
    ],
  };
  return [
    {
      $lookup: {
        from: bookingCollection,
        localField: "_id",
        foreignField: "equipmentId",
        as: "bookingEvents",
        pipeline: [
          {
            $match: { ...overlap, status: { $in: ["confirmed", "completed"] } },
          },
          { $project: events },
        ],
      },
    },
    {
      $lookup: {
        from: holdCollection,
        localField: "_id",
        foreignField: "equipmentId",
        as: "holdEvents",
        pipeline: [
          { $match: { ...overlap, ...consumingHold(now) } },
          { $project: events },
        ],
      },
    },
    {
      $set: {
        availableQuantity: {
          $let: {
            vars: {
              sweep: {
                $reduce: {
                  input: {
                    $sortArray: {
                      input: {
                        $reduce: {
                          input: {
                            $concatArrays: ["$bookingEvents", "$holdEvents"],
                          },
                          initialValue: [],
                          in: { $concatArrays: ["$$value", "$$this.events"] },
                        },
                      },
                      sortBy: { date: 1, delta: 1 },
                    },
                  },
                  initialValue: { used: 0, peak: 0 },
                  in: {
                    $let: {
                      vars: {
                        used: { $add: ["$$value.used", "$$this.delta"] },
                      },
                      in: {
                        used: "$$used",
                        peak: { $max: ["$$value.peak", "$$used"] },
                      },
                    },
                  },
                },
              },
            },
            in: { $max: [0, { $subtract: ["$units", "$$sweep.peak"] }] },
          },
        },
      },
    },
    { $unset: ["bookingEvents", "holdEvents"] },
  ];
}
