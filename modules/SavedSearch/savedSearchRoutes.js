import { Router } from 'express';
import { protect } from '../../middelWares/authMiddleware.js';
import { validation } from '../../middelWares/validation.js';
import * as savedSearches from './savedSearchController.js';
import { createSavedSearchValidator, savedSearchIdValidator, updateSavedSearchValidator } from './savedSearchValidation.js';

const router = Router();

router.get('/', protect, savedSearches.listSavedSearches);
router.post('/', protect, validation(createSavedSearchValidator), savedSearches.addSavedSearch);
router.patch('/:id', protect, validation(updateSavedSearchValidator), savedSearches.setSavedSearchActive);
router.delete('/:id', protect, validation(savedSearchIdValidator), savedSearches.deleteSavedSearch);

export default router;
