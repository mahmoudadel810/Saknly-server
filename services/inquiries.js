import propertyInquiryModel from '../Model/PropertyInquiryModel.js';
import propertyModel from '../Model/PropertyModel.js';
import userModel from '../Model/UserModel.js';
import { dispatchEmail } from './notify.js';
import logger from '../utils/logger.js';

export class InquiryError extends Error
{
    constructor(message, status)
    {
        super(message);
        this.status = status;
    }
}

/**
 * Sends an inquiry about a public listing to its agent or owner: stores it, links it to the
 * listing, and emails them (best effort). The API route and the assistant's send_inquiry use it.
 */
export const createInquiry = async ({ propertyId, name, email, phone, message }) =>
{
    const propertyDoc = await propertyModel.findById(propertyId);
    if (!propertyDoc) throw new InquiryError('Property not found', 404);
    if (!propertyDoc.isActive || !propertyDoc.isApproved) throw new InquiryError('Property is not available for inquiries', 400);

    const inquiry = await propertyInquiryModel.create({
        property: propertyId,
        name,
        email,
        phone,
        message,
        agent: propertyDoc.agent || propertyDoc.owner, // Assign to agent if exists, otherwise to owner
    });

    await inquiry.populate([
        { path: 'property', select: 'title price location images' },
        { path: 'agent', select: 'userName' },
    ]);

    if (inquiry.agent)
    {
        try
        {
            const agent = await userModel.findById(inquiry.agent).select('email');
            await dispatchEmail('inquiry.created', {
                inquiryId: String(inquiry._id),
                propertyId: String(propertyId),
                propertyTitle: inquiry.property?.title,
                agentEmail: agent?.email,
                name,
                email,
                phone,
                message,
            });
        }
        catch (error)
        {
            // The inquiry is stored either way
            logger.warn(`Inquiry notification email failed: ${error.message}`);
        }
    }

    await propertyModel.findByIdAndUpdate(propertyId, { $push: { inquiries: inquiry._id } });
    return inquiry;
};
