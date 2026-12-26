import type { Db, Filter, ObjectId } from "mongodb";

import { createCatalog } from "../marketplace/catalog.js";
import {
  dhakaTimeZone,
  summary,
  today,
  type Equipment,
} from "../marketplace/equipment.js";
import { createFavorites } from "../marketplace/favorites.js";
import {
  bookingCollection,
  currentListings,
  equipmentCollection,
} from "../marketplace/inventory.js";
import {
  bookingSummary,
  type PaymentSummary,
} from "../transactions/bookings.js";
import {
  paymentCollection,
  type Booking,
  type Payment,
} from "../transactions/payments.js";

const listingStatuses = () => ({ approved: 0, pending: 0, rejected: 0 });
const queryLimit = { maxTimeMS: 5000 };
const verifiedPayment = {
  provider: "stripe",
  livemode: false,
  status: "paid",
  currency: "BDT",
  verifiedAt: { $type: "date" },
  amountMinor: { $gt: 0 },
} as const;

function reportingMonths(dhakaDay: Date) {
  return Array.from({ length: 6 }, (_, index) =>
    new Date(
      Date.UTC(
        dhakaDay.getUTCFullYear(),
        dhakaDay.getUTCMonth() - 5 + index,
        1,
      ),
    )
      .toISOString()
      .slice(0, 7),
  );
}

function monthBucket(dateField: string, months: string[]) {
  return {
    $let: {
      vars: {
        month: {
          $dateToString: {
            date: dateField,
            format: "%Y-%m",
            timezone: dhakaTimeZone,
          },
        },
      },
      in: { $cond: [{ $in: ["$$month", months] }, "$$month", null] },
    },
  };
}

type ListingQueueEntry = {
  id: string;
  name: string;
  owner: string;
  image: Equipment["image"];
};

export function createDashboardOverview(db: Db, now = () => new Date()) {
  const bookings = db.collection<Booking>(bookingCollection);
  const payments = db.collection<Payment>(paymentCollection);
  const equipment = db.collection<Equipment>(equipmentCollection);
  const favorites = createFavorites(db, createCatalog(db));
  let bookingIndexes: Promise<string[]> | undefined;

  async function prepareUpcomingQueries() {
    bookingIndexes ??= bookings
      .createIndexes([
        {
          key: { customerId: 1, status: 1, startDate: 1, _id: 1 },
          name: "customer_next_rental",
        },
        {
          key: { ownerId: 1, status: 1, startDate: 1, _id: 1 },
          name: "owner_next_rental",
        },
      ])
      .catch((error: unknown) => {
        bookingIndexes = undefined;
        throw error;
      });
    await bookingIndexes;
  }

  async function nextRental(filter: Filter<Booking>) {
    const booking = await bookings.findOne(filter, {
      ...queryLimit,
      sort: { startDate: 1, _id: 1 },
    });
    if (!booking) return null;
    const payment = await payments.findOne<PaymentSummary>(
      { _id: booking._id },
      { ...queryLimit, projection: { status: 1, verifiedAt: 1 } },
    );
    return bookingSummary(booking, payment ?? undefined);
  }

  return {
    async customer(customerId: ObjectId) {
      const time = now();
      const upcoming = {
        customerId,
        status: "confirmed",
        startDate: { $gte: today(time) },
      } as const;
      await prepareUpcomingQueries();
      const [upcomingRentals, completedRentals, upcomingRental, saved] =
        await Promise.all([
          bookings.countDocuments(upcoming, queryLimit),
          bookings.countDocuments(
            { customerId, status: "completed" },
            queryLimit,
          ),
          nextRental(upcoming),
          favorites.list(customerId, { page: 1, pageSize: 3 }, time),
        ]);
      return {
        upcomingRentals,
        completedRentals,
        favorites: saved.total,
        upcomingRental,
        recentFavorites: saved.data.map((item) => ({
          ...summary(item),
          savedAt: item.savedAt,
        })),
      };
    },

    async owner(ownerId: ObjectId) {
      const day = today(now());
      const months = reportingMonths(day);
      await prepareUpcomingQueries();
      const [listings, completed, next] = await Promise.all([
        equipment
          .aggregate<{ _id: Equipment["status"]; count: number }>(
            [
              { $match: { ...currentListings, ownerId } },
              { $group: { _id: "$status", count: { $sum: 1 } } },
            ],
            queryLimit,
          )
          .toArray(),
        bookings
          .aggregate<{
            _id: string | null;
            count: number;
            amountMinor: number;
          }>(
            [
              { $match: { ownerId, status: "completed" } },
              {
                $lookup: {
                  from: paymentCollection,
                  localField: "_id",
                  foreignField: "_id",
                  pipeline: [
                    { $match: { ownerId, ...verifiedPayment } },
                    { $project: { amountMinor: 1, verifiedAt: 1 } },
                  ],
                  as: "payment",
                },
              },
              {
                $unwind: { path: "$payment", preserveNullAndEmptyArrays: true },
              },
              {
                $group: {
                  _id: monthBucket("$payment.verifiedAt", months),
                  count: { $sum: 1 },
                  amountMinor: { $sum: "$payment.amountMinor" },
                },
              },
            ],
            queryLimit,
          )
          .toArray(),
        nextRental({ ownerId, status: "confirmed", startDate: { $gte: day } }),
      ]);
      const statuses = listingStatuses();
      for (const { _id, count } of listings) statuses[_id] = count;
      const amounts = new Map(
        completed.map(({ _id, amountMinor }) => [_id, amountMinor]),
      );
      const monthlyEarnings = months.map((month) => ({
        month,
        amountMinor: amounts.get(month) ?? 0,
      }));
      return {
        listedEquipment: listings.reduce((total, row) => total + row.count, 0),
        listingStatuses: statuses,
        completedRentals: completed.reduce(
          (total, row) => total + row.count,
          0,
        ),
        totalEarningsMinor: completed.reduce(
          (total, row) => total + row.amountMinor,
          0,
        ),
        currentMonthEarningsMinor: monthlyEarnings.at(-1)!.amountMinor,
        monthlyEarnings,
        nextRental: next,
        currency: "BDT" as const,
      };
    },

    async admin() {
      const day = today(now());
      const months = reportingMonths(day);
      const rentalActivity = {
        confirmed: 0,
        inProgress: 0,
        completed: 0,
        cancelled: 0,
      };
      const [totalUsers, listings, revenue, activity] = await Promise.all([
        db
          .collection("users")
          .countDocuments({}, { ...queryLimit, hint: "_id_" }),
        equipment
          .aggregate<{
            _id: Equipment["status"];
            count: number;
            oldest: ListingQueueEntry;
          }>(
            [
              { $match: currentListings },
              {
                $group: {
                  _id: "$status",
                  count: { $sum: 1 },
                  oldest: {
                    $top: {
                      sortBy: { createdAt: 1, _id: 1 },
                      output: {
                        id: "$_id",
                        name: "$name",
                        owner: "$ownerName",
                        image: "$image",
                      },
                    },
                  },
                },
              },
            ],
            queryLimit,
          )
          .toArray(),
        payments
          .aggregate<{ amountMinor: number }>(
            [
              { $match: verifiedPayment },
              { $group: { _id: null, amountMinor: { $sum: "$amountMinor" } } },
            ],
            queryLimit,
          )
          .next(),
        bookings
          .aggregate<{
            _id: { status: keyof typeof rentalActivity; month: string | null };
            count: number;
          }>(
            [
              {
                $group: {
                  _id: {
                    month: monthBucket("$createdAt", months),
                    status: {
                      $cond: [
                        {
                          $and: [
                            { $eq: ["$status", "confirmed"] },
                            { $lte: ["$startDate", day] },
                            { $gte: ["$endDate", day] },
                          ],
                        },
                        "inProgress",
                        "$status",
                      ],
                    },
                  },
                  count: { $sum: 1 },
                },
              },
            ],
            queryLimit,
          )
          .toArray(),
      ]);
      const monthlyCounts = new Map<string, number>();
      for (const {
        _id: { status, month },
        count,
      } of activity) {
        rentalActivity[status] += count;
        if (month)
          monthlyCounts.set(month, (monthlyCounts.get(month) ?? 0) + count);
      }
      const pending = listings.find(({ _id }) => _id === "pending");
      return {
        totalUsers,
        totalEquipment: listings.reduce((total, row) => total + row.count, 0),
        totalBookings: activity.reduce((total, row) => total + row.count, 0),
        pendingApprovals: pending?.count ?? 0,
        rentalActivity,
        totalRevenueMinor: revenue?.amountMinor ?? 0,
        monthlyBookings: months.map((month) => ({
          month,
          count: monthlyCounts.get(month) ?? 0,
        })),
        nextPendingListing: pending?.oldest ?? null,
        currency: "BDT" as const,
      };
    },
  };
}
