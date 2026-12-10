import joi from 'joi';
import { GOVERNORATES, PROPERTY_TYPES } from '../../Model/PropertyModel.js';

const objectId = joi.string().trim().pattern(/^[0-9a-fA-F]{24}$/).messages({ 'string.pattern.base': 'المعرف غير صحيح' });

export const savedSearchFilters = joi.object({
    category: joi.string().valid('sale', 'rent', 'student'),
    type: joi.string().valid(...Object.values(PROPERTY_TYPES)),
    governorate: joi.string().valid(...GOVERNORATES),
    city: joi.string().trim().max(60),
    minPrice: joi.number().min(0),
    maxPrice: joi.number().min(0),
    minBedrooms: joi.number().integer().min(0).max(10),
});

export const createSavedSearchValidator = {
    body: joi.object({
        name: joi.string().trim().max(80).allow(''),
        query: joi.string().trim().max(200).allow(''),
        filters: savedSearchFilters.default({}),
    }),
};

export const savedSearchIdValidator = { params: joi.object({ id: objectId.required() }) };

export const updateSavedSearchValidator = {
    params: joi.object({ id: objectId.required() }),
    body: joi.object({ active: joi.boolean().required() }),
};
