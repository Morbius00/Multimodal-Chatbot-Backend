import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { User } from '../db/models';
import { hashPassword, comparePassword, generateToken, generateRefreshToken, verifyToken, authMiddleware, AuthenticatedRequest } from '../auth/jwt';
import { logger } from '../utils/logger';
import { env } from '../config/env';
import { signInWithGoogle } from '../auth/google';
import { sendPasswordResetEmail } from '../services/mailer';
import { frontendBaseUrl } from '../config/cors';

const router = Router();

// Validation schemas
const RegisterSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  name: z.string().min(1),
  role: z.enum(['user', 'admin']).optional().default('user'),
});

const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const ForgotPasswordSchema = z.object({
  email: z.string().email(),
});

const ResetPasswordSchema = z.object({
  token: z.string().min(20).max(200),
  password: z.string().min(6).max(200),
});

const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour
const RESET_COOLDOWN_MS = 60 * 1000; // at most one email per account per minute

const sha256 = (v: string) => crypto.createHash('sha256').update(v).digest('hex');

/** Tiny in-memory sliding-window limiter (per process; fine for a single free-tier instance). */
const hits = new Map<string, number[]>();
function tooMany(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 5000) for (const [k, v] of hits) if (v.every((t) => now - t >= windowMs)) hits.delete(k);
  return recent.length > max;
}

const RefreshTokenSchema = z.object({
  refreshToken: z.string().min(1),
});

/**
 * @swagger
 * /api/auth/register:
 *   post:
 *     summary: Register a new user
 *     description: Create a new user account
 *     tags: [Authentication]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - password
 *               - name
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 description: User email address
 *                 example: user@example.com
 *               password:
 *                 type: string
 *                 minLength: 6
 *                 description: User password
 *                 example: password123
 *               name:
 *                 type: string
 *                 description: User full name
 *                 example: John Doe
 *               role:
 *                 type: string
 *                 enum: [user, admin]
 *                 default: user
 *                 description: User role
 *                 example: user
 *     responses:
 *       201:
 *         description: User registered successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: User registered successfully
 *                 user:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: string
 *                       description: User ID
 *                     email:
 *                       type: string
 *                       description: User email
 *                     name:
 *                       type: string
 *                       description: User name
 *                     role:
 *                       type: string
 *                       description: User role
 *                 token:
 *                   type: string
 *                   description: JWT access token
 *                 refreshToken:
 *                   type: string
 *                   description: JWT refresh token
 *       400:
 *         description: Invalid request data or user already exists
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ValidationError'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
// POST /auth/register - Register a new user
router.post('/register', async (req, res) => {
  try {
    const { email, password, name, role } = RegisterSchema.parse(req.body);
    
    // Check if user already exists
    const existingUser = await User.findOne({ email: email.toLowerCase() });
    if (existingUser) {
      res.status(400).json({ 
        error: 'User already exists',
        message: 'A user with this email already exists'
      });
      return;
    }
    
    // Hash password
    const hashedPassword = await hashPassword(password);
    
    // Create user
    const user = new User({
      email: email.toLowerCase(),
      password: hashedPassword,
      name,
      role,
    });
    
    await user.save();
    
    // Generate tokens
    const token = generateToken(user._id.toString(), user.role);
    const refreshToken = generateRefreshToken(user._id.toString());
    
    logger.info({ 
      userId: user._id, 
      email: user.email,
      role: user.role 
    }, 'User registered successfully');
    
    res.status(201).json({
      success: true,
      message: 'User registered successfully',
      user: {
        id: user._id,
        email: user.email,
        name: user.name,
        role: user.role,
      },
      token,
      refreshToken,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      res.status(400).json({ 
        error: 'Invalid request data', 
        details: error.errors 
      });
      return;
    }
    
    logger.error({ error }, 'User registration failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @swagger
 * /api/auth/login:
 *   post:
 *     summary: Login user
 *     description: Authenticate user and return JWT tokens
 *     tags: [Authentication]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - password
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 description: User email address
 *                 example: user@example.com
 *               password:
 *                 type: string
 *                 description: User password
 *                 example: password123
 *     responses:
 *       200:
 *         description: Login successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Login successful
 *                 user:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: string
 *                       description: User ID
 *                     email:
 *                       type: string
 *                       description: User email
 *                     name:
 *                       type: string
 *                       description: User name
 *                     role:
 *                       type: string
 *                       description: User role
 *                 token:
 *                   type: string
 *                   description: JWT access token
 *                 refreshToken:
 *                   type: string
 *                   description: JWT refresh token
 *       400:
 *         description: Invalid request data
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ValidationError'
 *       401:
 *         description: Invalid credentials
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
// POST /auth/login - Login user
router.post('/login', async (req, res) => {
  try {
    const { email, password } = LoginSchema.parse(req.body);
    
    // Find user
    const user = await User.findOne({ email: email.toLowerCase() });
    if (!user) {
      res.status(401).json({ 
        error: 'Invalid credentials',
        message: 'Invalid email or password'
      });
      return;
    }
    
    // Check if user is active
    if (!user.isActive) {
      res.status(401).json({ 
        error: 'Account disabled',
        message: 'Your account has been disabled'
      });
      return;
    }
    
    // Verify password
    const isValidPassword = await comparePassword(password, user.password);
    if (!isValidPassword) {
      res.status(401).json({ 
        error: 'Invalid credentials',
        message: 'Invalid email or password'
      });
      return;
    }
    
    // Update last login
    user.lastLogin = new Date();
    await user.save();
    
    // Generate tokens
    const token = generateToken(user._id.toString(), user.role);
    const refreshToken = generateRefreshToken(user._id.toString());
    
    logger.info({ 
      userId: user._id, 
      email: user.email 
    }, 'User logged in successfully');
    
    res.json({
      success: true,
      message: 'Login successful',
      user: {
        id: user._id,
        email: user.email,
        name: user.name,
        role: user.role,
      },
      token,
      refreshToken,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      res.status(400).json({ 
        error: 'Invalid request data', 
        details: error.errors 
      });
      return;
    }
    
    logger.error({ error }, 'User login failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /auth/forgot-password - email a single-use reset link.
// Always answers the same way so it can't be used to discover which emails have accounts.
router.post('/forgot-password', async (req, res) => {
  const generic = {
    success: true,
    message: 'If an account exists for that email, a password reset link has been sent. It is valid for 1 hour.',
  };
  try {
    const { email } = ForgotPasswordSchema.parse(req.body);

    if (tooMany(`forgot:${req.ip}`, env.RESET_RATE_LIMIT, 15 * 60 * 1000)) {
      res.status(429).json({ error: 'Too many requests', message: 'Too many reset requests. Please try again in a few minutes.' });
      return;
    }

    const user = await User.findOne({ email: email.toLowerCase() }).select('+passwordResetRequestedAt');
    if (user && user.isActive) {
      const last = user.passwordResetRequestedAt?.getTime() ?? 0;
      if (Date.now() - last >= RESET_COOLDOWN_MS) {
        const token = crypto.randomBytes(32).toString('base64url');
        user.passwordResetTokenHash = sha256(token);
        user.passwordResetExpires = new Date(Date.now() + RESET_TOKEN_TTL_MS);
        user.passwordResetRequestedAt = new Date();
        await user.save();

        const link = `${frontendBaseUrl(req.get('origin'))}/?reset_token=${encodeURIComponent(token)}`;
        // Not awaited: response time must not reveal whether the account exists.
        void sendPasswordResetEmail(user.email, user.name, link).catch((error) =>
          logger.error({ error, userId: user._id }, 'Failed to send password reset email')
        );
        logger.info({ userId: user._id }, 'Password reset requested');
      }
    }
    res.json(generic);
  } catch (error) {
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: 'Invalid request data', message: 'Please enter a valid email address.', details: error.errors });
      return;
    }
    logger.error({ error }, 'Forgot password failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /auth/reset-password - set a new password using the emailed token
router.post('/reset-password', async (req, res) => {
  try {
    const { token, password } = ResetPasswordSchema.parse(req.body);

    if (tooMany(`reset:${req.ip}`, env.RESET_RATE_LIMIT * 2, 15 * 60 * 1000)) {
      res.status(429).json({ error: 'Too many requests', message: 'Too many attempts. Please try again in a few minutes.' });
      return;
    }

    // One atomic step: only a matching, unexpired token can be consumed, and only once.
    const hashedPassword = await hashPassword(password);
    const user = await User.findOneAndUpdate(
      { passwordResetTokenHash: sha256(token), passwordResetExpires: { $gt: new Date() } },
      {
        $set: { password: hashedPassword, passwordChangedAt: new Date() },
        $unset: { passwordResetTokenHash: '', passwordResetExpires: '', passwordResetRequestedAt: '' },
      }
    );

    if (!user) {
      res.status(400).json({
        error: 'Invalid or expired token',
        message: 'This reset link is invalid or has expired. Please request a new one.',
      });
      return;
    }

    logger.info({ userId: user._id }, 'Password reset completed');
    res.json({ success: true, message: 'Your password has been updated. You can now sign in.' });
  } catch (error) {
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: 'Invalid request data', message: 'Password must be at least 6 characters.', details: error.errors });
      return;
    }
    logger.error({ error }, 'Reset password failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});


/**
 * @swagger
 * /api/auth/refresh:
 *   post:
 *     summary: Refresh access token
 *     description: Get a new access token using refresh token
 *     tags: [Authentication]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - refreshToken
 *             properties:
 *               refreshToken:
 *                 type: string
 *                 description: JWT refresh token
 *                 example: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...
 *     responses:
 *       200:
 *         description: Token refreshed successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Token refreshed successfully
 *                 token:
 *                   type: string
 *                   description: New JWT access token
 *                 refreshToken:
 *                   type: string
 *                   description: New JWT refresh token
 *       400:
 *         description: Invalid request data
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ValidationError'
 *       401:
 *         description: Invalid refresh token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
// POST /auth/refresh - Refresh access token
router.post('/refresh', async (req, res) => {
  try {
    const { refreshToken } = RefreshTokenSchema.parse(req.body);
    
    // Verify refresh token
    const payload = verifyToken(refreshToken);
    
    // Check if it's a refresh token
    if ((payload as any).type !== 'refresh') {
      res.status(401).json({ 
        error: 'Invalid token type',
        message: 'Token is not a refresh token'
      });
      return;
    }
    
    // Find user
    const user = await User.findById(payload.sub);
    if (!user || !user.isActive) {
      res.status(401).json({ 
        error: 'Invalid token',
        message: 'User not found or inactive'
      });
      return;
    }
    
    // A password reset revokes every refresh token issued before it
    if (user.passwordChangedAt && payload.iat < Math.floor(user.passwordChangedAt.getTime() / 1000)) {
      res.status(401).json({ error: 'Invalid token', message: 'Session expired. Please sign in again.' });
      return;
    }

    // Generate new tokens
    const newToken = generateToken(user._id.toString(), user.role);
    const newRefreshToken = generateRefreshToken(user._id.toString());
    
    logger.info({ 
      userId: user._id, 
      email: user.email 
    }, 'Token refreshed successfully');
    
    res.json({
      success: true,
      message: 'Token refreshed successfully',
      token: newToken,
      refreshToken: newRefreshToken,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      res.status(400).json({ 
        error: 'Invalid request data', 
        details: error.errors 
      });
      return;
    }
    
    logger.error({ error }, 'Token refresh failed');
    res.status(401).json({ 
      error: 'Invalid refresh token',
      message: 'Could not refresh token'
    });
  }
});

// POST /auth/google - Sign in with Google ID token
router.post('/google', async (req, res) => {
  try {
    const schema = z.object({ idToken: z.string().min(1) });
    const { idToken } = schema.parse(req.body);

    const result = await signInWithGoogle(idToken);

    res.json({
      success: true,
      message: 'Signed in with Google successfully',
      user: result.user,
      token: result.token,
      refreshToken: result.refreshToken,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: 'Invalid request data', details: error.errors });
      return;
    }

    logger.error({ error }, 'Google sign-in failed');
    res.status(401).json({ error: 'Google sign-in failed', message: (error as Error).message });
  }
});

/**
 * @swagger
 * /api/auth/me:
 *   get:
 *     summary: Get current user profile
 *     description: Get the profile of the currently authenticated user
 *     tags: [Authentication]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: User profile retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 user:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: string
 *                       description: User ID
 *                     email:
 *                       type: string
 *                       description: User email
 *                     name:
 *                       type: string
 *                       description: User name
 *                     role:
 *                       type: string
 *                       description: User role
 *                     lastLogin:
 *                       type: string
 *                       format: date-time
 *                       description: Last login timestamp
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
// GET /auth/me - Get current user profile
router.get('/me', authMiddleware, async (req: AuthenticatedRequest, res) => {
  try {
    if (!req.user) {
      res.status(401).json({ error: 'User not authenticated' });
      return;
    }
    
    const user = await User.findById(req.user.sub).select('-password');
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    
    res.json({
      success: true,
      user: {
        id: user._id,
        email: user.email,
        name: user.name,
        role: user.role,
        lastLogin: user.lastLogin,
      },
    });
  } catch (error) {
    logger.error({ error }, 'Get user profile failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
