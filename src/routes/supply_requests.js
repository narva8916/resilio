import express from 'express';
import { query, queryOne, queryAll } from '../db/pool.js';
import { AppError } from '../middleware/errorHandler.js';
import { verifyJWT } from '../middleware/authMiddleware.js';

const router = express.Router();

/**
 * POST /api/supply_requests
 * Create a supply request for a pin
 */
router.post('/', verifyJWT, async (req, res, next) => {
  try {
    const userId = req.user.id;
    const { pin_id, item_category, item_name, quantity_needed, unit, urgency_level } = req.body;

    // Validate required fields
    if (!pin_id || !item_category || !item_name || !quantity_needed || !unit) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'pin_id, item_category, item_name, quantity_needed, y unit son requeridos',
        message_en: 'pin_id, item_category, item_name, quantity_needed, and unit are required'
      });
    }

    // Verify pin exists
    const pin = await queryOne(
      `SELECT id FROM resilio_schema.pins WHERE id = $1`,
      [pin_id]
    );

    if (!pin) {
      return res.status(404).json({
        error: 'PIN_NOT_FOUND',
        message: 'Pin no encontrado',
        message_en: 'Pin not found'
      });
    }

    // Create supply request
    const supplyData = await queryOne(
      `INSERT INTO resilio_schema.supply_requests 
       (pin_id, item_category, item_name, quantity_needed, quantity_fulfilled, unit, urgency_level, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 0, $5, $6, NOW(), NOW())
       RETURNING *`,
      [pin_id, item_category, item_name, quantity_needed, unit, urgency_level || 'medium']
    );

    if (!supplyData) {
      console.log(`[SUPPLY_ERROR] Failed to create supply request`);
      throw new AppError(
        'Error al crear solicitud de suministros',
        'Error creating supply request',
        500,
        'SUPPLY_CREATE_ERROR'
      );
    }

    console.log(`[SUPPLY_SUCCESS] Supply request created: supply_id=${supplyData.id}, pin_id=${pin_id}`);

    res.status(201).json({
      message: 'Solicitud de suministros creada exitosamente',
      message_en: 'Supply request created successfully',
      supply_request: supplyData
    });
  } catch (error) {
    next(error);
  }
});

/**
 * PATCH /api/supply_requests/:id
 * Update a supply request (quantity_fulfilled)
 */
router.patch('/:id', verifyJWT, async (req, res, next) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;
    const { quantity_fulfilled, status } = req.body;

    // Fetch current supply request and pin info
    const supply = await queryOne(
      `SELECT sr.* FROM resilio_schema.supply_requests sr WHERE sr.id = $1`,
      [id]
    );

    if (!supply) {
      return res.status(404).json({
        error: 'SUPPLY_NOT_FOUND',
        message: 'Solicitud de suministros no encontrada',
        message_en: 'Supply request not found'
      });
    }

    // Get pin creator
    const pinInfo = await queryOne(
      `SELECT creator_id FROM resilio_schema.pins WHERE id = $1`,
      [supply.pin_id]
    );

    // Check permissions: creator or coordinator
    const userRole = req.user.role || 'victim';
    const isCreator = pinInfo && pinInfo.creator_id === userId;
    const isCoordinator = userRole === 'coordinator' || userRole === 'admin';

    if (!isCreator && !isCoordinator) {
      return res.status(403).json({
        error: 'PERMISSION_DENIED',
        message: 'No tienes permiso para actualizar esta solicitud',
        message_en: 'You do not have permission to update this supply request'
      });
    }

    const updateData = {
      updated_at: new Date().toISOString()
    };

    if (quantity_fulfilled !== undefined) {
      updateData.quantity_fulfilled = quantity_fulfilled;
    }

    const updateFields = [];
    const queryParams = [];
    let paramIndex = 1;

    if (quantity_fulfilled !== undefined) {
      updateFields.push(`quantity_fulfilled = $${paramIndex++}`);
      queryParams.push(quantity_fulfilled);
    }

    updateFields.push(`updated_at = NOW()`);
    queryParams.push(id);

    const updatedSupply = await queryOne(
      `UPDATE resilio_schema.supply_requests SET ${updateFields.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
      queryParams
    );

    if (!updatedSupply) {
      throw new AppError(
        'Error al actualizar solicitud',
        'Error updating supply request',
        500,
        'SUPPLY_UPDATE_ERROR'
      );
    }

    console.log(`[SUPPLY_SUCCESS] Supply request updated: supply_id=${id}`);

    res.json({
      message: 'Solicitud de suministros actualizada exitosamente',
      message_en: 'Supply request updated successfully',
      supply_request: updatedSupply
    });
  } catch (error) {
    next(error);
  }
});

/**
 * DELETE /api/supply_requests/:id
 * Delete a supply request
 */
router.delete('/:id', verifyJWT, async (req, res, next) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;
    const userRole = req.user.role || 'victim';

    // Fetch supply request and verify permissions
    const supply = await queryOne(
      `SELECT sr.*, p.creator_id FROM resilio_schema.supply_requests sr 
       JOIN resilio_schema.pins p ON sr.pin_id = p.id 
       WHERE sr.id = $1`,
      [id]
    );

    if (!supply) {
      return res.status(404).json({
        error: 'SUPPLY_NOT_FOUND',
        message: 'Solicitud de suministros no encontrada',
        message_en: 'Supply request not found'
      });
    }

    const isCreator = supply.creator_id === userId;
    const isCoordinator = userRole === 'coordinator' || userRole === 'admin';

    if (!isCreator && !isCoordinator) {
      return res.status(403).json({
        error: 'PERMISSION_DENIED',
        message: 'No tienes permiso para eliminar esta solicitud',
        message_en: 'You do not have permission to delete this supply request'
      });
    }

    await query(
      `DELETE FROM resilio_schema.supply_requests WHERE id = $1`,
      [id]
    );

    console.log(`[SUPPLY_SUCCESS] Supply request deleted: supply_id=${id}`);

    res.json({
      message: 'Solicitud de suministros eliminada exitosamente',
      message_en: 'Supply request deleted successfully'
    });
  } catch (error) {
    next(error);
  }
});

export default router;
