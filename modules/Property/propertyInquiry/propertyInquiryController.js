import propertyInquiryModel from "../../../Model/PropertyInquiryModel.js";
import propertyModel from "../../../Model/PropertyModel.js";
import { asyncHandler, AppError } from "../../../middelWares/errorMiddleware.js";
import
{
  applyPagination,
  createPaginatedResponse,
} from "../../../utils/pagination.js";
import { createInquiry, InquiryError } from "../../../services/inquiries.js";

const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");


export const createPropertyInquiry = asyncHandler(async (req, res, next) => {
  const { property, name, email, phone, message } = req.body;

  if (!property || !name || !email || !phone || !message) {
    return next(new AppError("All fields are required", 400));
  }

  let inquiry;
  try {
    inquiry = await createInquiry({ propertyId: property, name, email, phone, message });
  } catch (error) {
    if (error instanceof InquiryError) return next(new AppError(error.message, error.status));
    throw error;
  }

  res.status(201).json({
    success: true,
    message: "Property inquiry submitted successfully",
    data: inquiry,
  });
});

export const getPropertyInquiries = asyncHandler(async (req, res, next) =>
{
  const { page = 1, limit = 10, status, propertyId, isRead, search } = req.query;

  // Build filter object
  const filter = {};

  if (typeof status === "string" && ["new", "in-progress", "responded", "closed"].includes(status))
  {
    filter.status = status;
  }

  if (typeof propertyId === "string" && /^[0-9a-fA-F]{24}$/.test(propertyId))
  {
    filter.property = propertyId;
  }

  if (isRead !== undefined)
  {
    filter.isRead = isRead === "true";
  }

  if (typeof search === "string" && search.trim())
  {
    const safeSearch = escapeRegex(search.trim().slice(0, 100));
    filter.$or = [
      { name: { $regex: safeSearch, $options: "i" } },
      { email: { $regex: safeSearch, $options: "i" } },
      { message: { $regex: safeSearch, $options: "i" } },
    ];
  }

  const currentPage = Math.max(parseInt(page, 10) || 1, 1);
  const pageSize = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 50);

  const inquiries = await propertyInquiryModel.find(filter)
    .populate([
      { path: "property", select: "title price location images" },
      { path: "agent", select: "userName email phone" },
    ])
    .sort({ createdAt: -1 })
    .skip((currentPage - 1) * pageSize)
    .limit(pageSize);

  const total = await propertyInquiryModel.countDocuments(filter);

  res.status(200).json({
    success: true,
    message: "Property inquiries retrieved successfully",
    data: inquiries,
    pagination: {
      page: currentPage,
      limit: pageSize,
      total,
    },
  });
});

export const getPropertyInquiryById = asyncHandler(async (req, res, next) =>
{
  const { id } = req.params;

  const inquiry = await propertyInquiryModel.findById(id).populate([
    { path: "property", select: "title price location images owner agent" },
    { path: "agent", select: "userName email phone" },
  ]);

  if (!inquiry)
  {
    return next(new AppError("Property inquiry not found", 404));
  }

  // Mark as read if not already read
  if (!inquiry.isRead)
  {
    inquiry.isRead = true;
    await inquiry.save();
  }

  res.status(200).json({
    success: true,
    message: "Property inquiry retrieved successfully",
    data: inquiry,
  });
});


export const updateInquiryStatus = asyncHandler(async (req, res, next) =>
{
  const { id } = req.params;
  const { status } = req.body;

  if (!status)
  {
    return next(new AppError("Status is required", 400));
  }

  // Validate status
  const validStatuses = ["new", "in-progress", "responded", "closed"];
  if (!validStatuses.includes(status))
  {
    return next(new AppError("Invalid status value", 400));
  }

  const inquiry = await propertyInquiryModel.findById(id);

  if (!inquiry)
  {
    return next(new AppError("Property inquiry not found", 404));
  }

  inquiry.status = status;
  await inquiry.save();

  res.status(200).json({
    success: true,
    message: "Inquiry status updated successfully",
    data: inquiry,
  });
});


export const deletePropertyInquiry = asyncHandler(async (req, res, next) =>
{
  const { id } = req.params;

  const inquiry = await propertyInquiryModel.findById(id);

  if (!inquiry)
  {
    return next(new AppError("Property inquiry not found", 404));
  }

  // Only admin can delete inquiries
  if (req.user.role !== "admin")
  {
    return next(new AppError("Not authorized to delete inquiries", 403));
  }

  await propertyInquiryModel.findByIdAndDelete(id);
  // Keep Property.inquiries (and its inquiriesCount virtual) in sync
  await propertyModel.updateOne({ _id: inquiry.property }, { $pull: { inquiries: inquiry._id } });

  res.status(200).json({
    success: true,
    message: "Property inquiry deleted successfully",
  });
});

export const getInquiryStats = asyncHandler(async (req, res) =>
{
  const stats = await propertyInquiryModel.aggregate([
    {
      $group: {
        _id: null,
        totalInquiries: { $sum: 1 },
        newInquiries: {
          $sum: { $cond: [{ $eq: ["$status", "new"] }, 1, 0] },
        },
        inProgressInquiries: {
          $sum: { $cond: [{ $eq: ["$status", "in-progress"] }, 1, 0] },
        },
        respondedInquiries: {
          $sum: { $cond: [{ $eq: ["$status", "responded"] }, 1, 0] },
        },
        closedInquiries: {
          $sum: { $cond: [{ $eq: ["$status", "closed"] }, 1, 0] },
        },
        unreadInquiries: {
          $sum: { $cond: [{ $eq: ["$isRead", false] }, 1, 0] },
        },
      },
    },
  ]);

  const statusDistribution = await propertyInquiryModel.aggregate([
    {
      $group: {
        _id: "$status",
        count: { $sum: 1 },
      },
    },
    { $sort: { count: -1 } },
  ]);

  const agentStats = await propertyInquiryModel.aggregate([
    {
      $group: {
        _id: "$agent",
        totalInquiries: { $sum: 1 },
        newInquiries: {
          $sum: { $cond: [{ $eq: ["$status", "new"] }, 1, 0] },
        },
        unreadInquiries: {
          $sum: { $cond: [{ $eq: ["$isRead", false] }, 1, 0] },
        },
      },
    },
    { $sort: { totalInquiries: -1 } },
    { $limit: 10 },
  ]);

  // Populate agent names
  const agentStatsWithNames = await propertyInquiryModel.populate(agentStats, {
    path: "_id",
    select: "userName email",
    model: "User",
  });

  res.status(200).json({
    success: true,
    message: "Inquiry statistics retrieved successfully",
    data: {
      overview: stats[0] || {
        totalInquiries: 0,
        newInquiries: 0,
        inProgressInquiries: 0,
        respondedInquiries: 0,
        closedInquiries: 0,
        unreadInquiries: 0,
      },
      statusDistribution,
      topAgents: agentStatsWithNames,
    },
  });
});
