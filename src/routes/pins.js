import express from 'express';
import { query, queryOne, queryAll } from '../db/pool.js';
import { AppError } from '../middleware/errorHandler.js';
import { verifyJWT } from '../middleware/authMiddleware.js';

const router = express.Router();

/**
 * Validation middleware for pin creation/update
 */
const validatePinData = (req, res, next) => {
  const { location, type, severity, description } = req.body;

  // Validate location format: { lat: number, lng: number }
  if (location) {
    if (!location.lat || !location.lng || typeof location.lat !== 'number' || typeof location.lng !== 'number') {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Ubicación debe ser un objeto con propiedades lat y lng numéricos',
        message_en: 'Location must be an object with numeric lat and lng properties',
        field: 'location'
      });
    }
    // Validate latitude and longitude ranges
    if (location.lat < -90 || location.lat > 90 || location.lng < -180 || location.lng > 180) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Coordenadas geográficas están fuera de rango',
        message_en: 'Geographic coordinates are out of range',
        field: 'location'
      });
    }
  }

  // Validate type enum
  if (type && !['damage', 'supply_request', 'help_needed'].includes(type)) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      message: 'Tipo de pin debe ser: damage, supply_request, o help_needed',
      message_en: 'Pin type must be: damage, supply_request, or help_needed',
      field: 'type'
    });
  }

  // Validate severity enum
  if (severity && !['low', 'medium', 'high', 'critical'].includes(severity)) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      message: 'Severidad debe ser: low, medium, high, o critical',
      message_en: 'Severity must be: low, medium, high, or critical',
      field: 'severity'
    });
  }

  next();
};

/**
 * POST /api/pins
 * Create a new pin
 * Requires: location, type, severity, description
 */
router.post('/', verifyJWT, validatePinData, async (req, res, next) => {
  try {
    const userId = req.user.id;
    const { location, type, severity, description, photo_url, is_private } = req.body;

    // Validate required fields
    if (!location || !type || !severity || !description) {
      console.log(`[PIN_ERROR] Validation failed: missing required fields from user=${userId}`);
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Ubicación, tipo, severidad y descripción son requeridos',
        message_en: 'Location, type, severity, and description are required'
      });
    }

    // If severity is critical, photo is required (optional for MVP - can relax this)
    if (severity === 'critical' && !photo_url) {
      console.log(`[PIN_WARNING] Critical pin without photo from user=${userId}`);
      // For MVP, allow creation without photo but log it
    }

    // Insert pin into database with PostGIS Point
    const pinData = await queryOne(
      `INSERT INTO resilio_schema.pins 
       (creator_id, pin_type, location, severity, status, description, photo_url, is_private, created_at, updated_at)
       VALUES ($1, $2, ST_GeomFromText('POINT(${location.lng} ${location.lat})', 4326), $3, $4, $5, $6, $7, NOW(), NOW())
       RETURNING id, creator_id, pin_type, location, severity, status, description, photo_url, is_private, created_at, updated_at`,
      [userId, type, severity, 'reported', description, photo_url || null, is_private || false]
    );

    if (!pinData) {
      console.log(`[PIN_ERROR] Failed to create pin: user_id=${userId}`);
      throw new AppError(
        'Error al crear pin',
        'Error creating pin',
        500,
        'PIN_CREATE_ERROR'
      );
    }

    console.log(`[PIN_SUCCESS] Pin created: pin_id=${pinData.id}, creator_id=${userId}`);

    res.status(201).json({
      message: 'Pin reportado exitosamente',
      message_en: 'Pin reported successfully',
      pin: formatPinResponse(pinData)
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/pins
 * Get all public pins with optional filters
 * Query params: ?type=damage&severity=critical&status=reported&limit=50&offset=0
 */
router.get('/', async (req, res, next) => {
  try {
    const { type, severity, status, limit = 50, offset = 0 } = req.query;

    // Build dynamic WHERE clause
    let whereConditions = ['is_private = false'];
    let queryParams = [];
    let paramIndex = 1;

    if (type) {
      whereConditions.push(`pin_type = $${paramIndex++}`);
      queryParams.push(type);
    }
    if (severity) {
      whereConditions.push(`severity = $${paramIndex++}`);
      queryParams.push(severity);
    }
    if (status) {
      whereConditions.push(`status = $${paramIndex++}`);
      queryParams.push(status);
    }

    const whereClause = whereConditions.join(' AND ');

    // Get total count
    const countResult = await queryOne(
      `SELECT COUNT(*) as total FROM resilio_schema.pins WHERE ${whereClause}`,
      queryParams
    );

    // Get pins with offset and limit
    const pinData = await queryAll(
      `SELECT id, creator_id, pin_type, location, severity, status, description, photo_url, is_private, created_at, updated_at
       FROM resilio_schema.pins 
       WHERE ${whereClause}
       ORDER BY created_at DESC 
       LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      [...queryParams, parseInt(limit), parseInt(offset)]
    );

    res.json({
      message: 'Pins obtenidos exitosamente',
      message_en: 'Pins retrieved successfully',
      pins: pinData.map(formatPinResponse),
      pagination: {
        total: parseInt(countResult.total),
        limit: parseInt(limit),
        offset: parseInt(offset)
      }
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/pins/nearby
 * Get pins near a location within a radius
 * Query params: ?lat=X&lng=Y&radius=5&limit=50&offset=0
 */
router.get('/nearby', async (req, res, next) => {
  try {
    const { lat, lng, radius = 5, limit = 50, offset = 0 } = req.query;

    if (!lat || !lng) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Parámetros lat y lng son requeridos',
        message_en: 'lat and lng parameters are required'
      });
    }

    // Use PostGIS ST_DWithin to find pins within radius (in km, convert to meters)
    const radiusMeters = parseFloat(radius) * 1000;

    const pinData = await queryAll(
      `SELECT id, creator_id, pin_type, location, severity, status, description, photo_url, is_private, created_at, updated_at
       FROM resilio_schema.pins
       WHERE is_private = false 
       AND ST_DWithin(location, ST_GeomFromText('POINT(${parseFloat(lng)} ${parseFloat(lat)})', 4326), $1)
       ORDER BY location <-> ST_GeomFromText('POINT(${parseFloat(lng)} ${parseFloat(lat)})', 4326)
       LIMIT $2 OFFSET $3`,
      [radiusMeters, parseInt(limit), parseInt(offset)]
    );

    res.json({
      message: 'Pins cercanos obtenidos exitosamente',
      message_en: 'Nearby pins retrieved successfully',
      pins: (pinData || []).map(formatPinResponse),
      pagination: {
        total: pinData ? pinData.length : 0,
        limit: parseInt(limit),
        offset: parseInt(offset)
      }
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/pins/:id
 * Get full details of a specific pin
 */
router.get('/:id', async (req, res, next) => {
  try {
    const { id } = req.params;

    const pinData = await queryOne(
      `SELECT id, creator_id, pin_type, location, severity, status, description, photo_url, is_private, verified_by, created_at, updated_at
       FROM resilio_schema.pins
       WHERE id = $1`,
      [id]
    );

    if (!pinData) {
      return res.status(404).json({
        error: 'PIN_NOT_FOUND',
        message: 'Pin no encontrado',
        message_en: 'Pin not found'
      });
    }

    res.json({
      message: 'Pin obtenido exitosamente',
      message_en: 'Pin retrieved successfully',
      pin: formatPinResponse(pinData)
    });
  } catch (error) {
    next(error);
  }
});

/**
 * PATCH /api/pins/:id
 * Update a pin
 * Creator can update before verified; coordinators can update status/verified_by
 */
router.patch('/:id', verifyJWT, validatePinData, async (req, res, next) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;
    const { description, severity, status, photo_url, verified_by } = req.body;

    // Fetch current pin
    const currentPin = await queryOne(
      `SELECT id, creator_id, status FROM resilio_schema.pins WHERE id = $1`,
      [id]
    );

    if (!currentPin) {
      return res.status(404).json({
        error: 'PIN_NOT_FOUND',
        message: 'Pin no encontrado',
        message_en: 'Pin not found'
      });
    }

    // Check permissions
    const isCreator = currentPin.creator_id === userId;
    const userRole = req.user.role || 'victim';
    const isCoordinator = userRole === 'coordinator' || userRole === 'admin';

    if (!isCreator && !isCoordinator) {
      console.log(`[PIN_ERROR] Unauthorized update attempt: user_id=${userId}, pin_id=${id}`);
      return res.status(403).json({
        error: 'PERMISSION_DENIED',
        message: 'No tienes permiso para actualizar este pin',
        message_en: 'You do not have permission to update this pin'
      });
    }

    // Build update object
    const updateData = {};
    const updateFields = [];
    const queryParams = [];
    let paramIndex = 1;

    // Creators can update details before verification
    if (isCreator && currentPin.status === 'reported') {
      if (description !== undefined) {
        updateFields.push(`description = $${paramIndex++}`);
        queryParams.push(description);
      }
      if (severity !== undefined) {
        updateFields.push(`severity = $${paramIndex++}`);
        queryParams.push(severity);
      }
      if (photo_url !== undefined) {
        updateFields.push(`photo_url = $${paramIndex++}`);
        queryParams.push(photo_url);
      }
    }

    // Coordinators can update status and verified_by
    if (isCoordinator) {
      if (status !== undefined && ['reported', 'verified', 'in_progress', 'resolved'].includes(status)) {
        updateFields.push(`status = $${paramIndex++}`);
        queryParams.push(status);
      }
      if (verified_by !== undefined) {
        updateFields.push(`verified_by = $${paramIndex++}`);
        queryParams.push(verified_by);
      }
    }

    // Always update updated_at
    updateFields.push(`updated_at = NOW()`);

    if (updateFields.length === 1) {
      // Only updated_at, no actual changes
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'No hay campos para actualizar',
        message_en: 'No fields to update'
      });
    }

    // Update pin
    queryParams.push(id);
    const updatedPin = await queryOne(
      `UPDATE resilio_schema.pins SET ${updateFields.join(', ')} WHERE id = $${paramIndex + 1} RETURNING *`,
      queryParams
    );

    if (!updatedPin) {
      console.log(`[PIN_ERROR] Failed to update pin ${id}`);
      throw new AppError(
        'Error al actualizar pin',
        'Error updating pin',
        500,
        'PIN_UPDATE_ERROR'
      );
    }

    console.log(`[PIN_SUCCESS] Pin updated: pin_id=${id}, updated_by=${userId}`);

    res.json({
      message: 'Pin actualizado exitosamente',
      message_en: 'Pin updated successfully',
      pin: formatPinResponse(updatedPin)
    });
  } catch (error) {
    next(error);
  }
});

/**
 * DELETE /api/pins/:id
 * Delete a pin
 * Creator can delete if status=reported; admin can delete anytime
 */
router.delete('/:id', verifyJWT, async (req, res, next) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;
    const userRole = req.user.role || 'victim';

    // Fetch current pin
    const pin = await queryOne(
      `SELECT id, creator_id, status FROM resilio_schema.pins WHERE id = $1`,
      [id]
    );

    if (!pin) {
      return res.status(404).json({
        error: 'PIN_NOT_FOUND',
        message: 'Pin no encontrado',
        message_en: 'Pin not found'
      });
    }

    // Check permissions
    const isCreator = pin.creator_id === userId;
    const isAdmin = userRole === 'admin';
    const canDeleteIfReported = isCreator && pin.status === 'reported';

    if (!isAdmin && !canDeleteIfReported) {
      console.log(`[PIN_ERROR] Unauthorized delete attempt: user_id=${userId}, pin_id=${id}`);
      return res.status(403).json({
        error: 'PERMISSION_DENIED',
        message: 'No tienes permiso para eliminar este pin',
        message_en: 'You do not have permission to delete this pin'
      });
    }

    // Delete supply requests first (cascade)
    await query(`DELETE FROM resilio_schema.supply_requests WHERE pin_id = $1`, [id]);

    // Delete pin
    await query(`DELETE FROM resilio_schema.pins WHERE id = $1`, [id]);

    console.log(`[PIN_SUCCESS] Pin deleted: pin_id=${id}, deleted_by=${userId}`);

    res.json({
      message: 'Pin eliminado exitosamente',
      message_en: 'Pin deleted successfully'
    });
  } catch (error) {
    next(error);
  }
});

/**
 * Helper function to format pin response
 */
function formatPinResponse(pin) {
  // Parse location from PostGIS
  let lat = null;
  let lng = null;
  
  if (pin.location) {
    try {
      // PostGIS returns geometry in different formats depending on the driver
      if (typeof pin.location === 'string') {
        // EWKT format: "POINT(lng lat)"
        const match = pin.location.match(/POINT\(([-\d.]+)\s+([-\d.]+)\)/);
        if (match) {
          lng = parseFloat(match[1]);
          lat = parseFloat(match[2]);
        }
      } else if (pin.location.coordinates) {
        // GeoJSON format
        lng = pin.location.coordinates[0];
        lat = pin.location.coordinates[1];
      }
    } catch (e) {
      console.error('Error parsing location:', e);
    }
  }

  return {
    id: pin.id,
    type: pin.pin_type,
    location: {
      lat,
      lng
    },
    severity: pin.severity,
    status: pin.status,
    description: pin.description,
    photo_url: pin.photo_url,
    is_private: pin.is_private,
    creator_id: pin.creator_id,
    verified_by: pin.verified_by,
    created_at: pin.created_at,
    updated_at: pin.updated_at
  };
}

export default router;
