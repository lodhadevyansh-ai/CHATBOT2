import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { config } from '../config/index.js';
import { isMongoConnected } from '../db/mongo.js';
import { UserRepo, PasswordResetTokenRepo, DuplicateKeyError } from '../repositories/index.js';
import { AccountDeletionService } from '../services/accountDeletionService.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { authLimiter, passwordResetLimiter } from '../middleware/rateLimit.js';
import { validateBody } from '../middleware/validate.js';
import { analyticsService } from '../services/analyticsService.js';
import { sendPasswordResetEmail } from '../utils/mailer.js';

const router = express.Router();

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function hashResetCode(code) {
  return crypto.createHash('sha256').update(String(code).trim()).digest('hex');
}

function timingSafeHexEqual(hexA, hexB) {
  if (typeof hexA !== 'string' || typeof hexB !== 'string') return false;
  const bufA = Buffer.from(hexA, 'hex');
  const bufB = Buffer.from(hexB, 'hex');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function signSessionToken(user) {
  const id = user._id ? user._id.toString() : user.id;
  const tokenVersion = Number.isInteger(user.tokenVersion) ? user.tokenVersion : 0;
  const role = user.role || (config.adminEmails.includes(String(user.email || '').toLowerCase()) ? 'admin' : 'user');
  return jwt.sign(
    {
      id,
      username: user.username,
      email: user.email,
      role,
      tokenVersion
    },
    config.jwtSecret,
    { algorithm: 'HS256', expiresIn: config.jwtExpiresIn }
  );
}

function toPublicUser(user) {
  const id = user._id ? user._id.toString() : user.id;
  const role = user.role || (config.adminEmails.includes(String(user.email || '').toLowerCase()) ? 'admin' : 'user');
  return {
    id,
    username: user.username,
    email: user.email,
    role
  };
}

function ensureDatabaseAvailable(res) {
  if (!isMongoConnected()) {
    res.status(503).json({ error: 'Database temporarily unavailable. Please try again later.' });
    return false;
  }
  return true;
}

// POST /api/auth/signup
router.post(
  '/signup',
  authLimiter,
  validateBody({
    username: {
      type: 'string',
      required: true,
      trim: true,
      minLength: 3,
      maxLength: 50,
      requiredMessage: 'Username, email, and password are required.',
      minLengthMessage: 'Username must be at least 3 characters long.'
    },
    email: {
      type: 'string',
      required: true,
      trim: true,
      maxLength: 254,
      pattern: EMAIL_REGEX,
      requiredMessage: 'Username, email, and password are required.',
      patternMessage: 'Please enter a valid email address.'
    },
    password: {
      type: 'string',
      required: true,
      minLength: config.security.passwordMinLength,
      maxLength: 128,
      requiredMessage: 'Username, email, and password are required.',
      minLengthMessage: `Password must be at least ${config.security.passwordMinLength} characters long.`
    }
  }),
  async (req, res) => {
    if (!ensureDatabaseAvailable(res)) return;
    try {
      const { username, email, password } = req.body;
      const normalizedEmail = email.trim().toLowerCase();

      const saltRounds = 10;
      const passwordHash = await bcrypt.hash(password, saltRounds);
      const role = config.adminEmails.includes(normalizedEmail) ? 'admin' : 'user';

      const newUser = await UserRepo.create({
        username: username.trim(),
        email: normalizedEmail,
        passwordHash,
        role
      });

      analyticsService.trackSignup(newUser);

      const token = signSessionToken(newUser);

      res.status(201).json({
        message: 'Account created successfully!',
        token,
        user: toPublicUser(newUser)
      });
    } catch (err) {
      if (err instanceof DuplicateKeyError) {
        return res.status(400).json({ error: err.message });
      }
      console.error('Signup error:', err.message);
      res.status(500).json({ error: 'Server error during signup. Please try again.' });
    }
  }
);

// POST /api/auth/login
router.post(
  '/login',
  authLimiter,
  validateBody({
    loginIdentifier: {
      type: 'string',
      required: true,
      trim: true,
      maxLength: 254,
      requiredMessage: 'Please enter your email/username and password.'
    },
    password: {
      type: 'string',
      required: true,
      maxLength: 128,
      requiredMessage: 'Please enter your email/username and password.'
    }
  }),
  async (req, res) => {
    if (!ensureDatabaseAvailable(res)) return;
    try {
      const { loginIdentifier, password } = req.body;
      const user = await UserRepo.findByLoginIdentifier(loginIdentifier);

      if (!user || !user.passwordHash) {
        return res.status(401).json({ error: 'Invalid credentials.' });
      }

      const isPasswordValid = await bcrypt.compare(password, user.passwordHash);
      if (!isPasswordValid) {
        return res.status(401).json({ error: 'Invalid credentials.' });
      }

      await UserRepo.updateLastLogin(user._id);
      const token = signSessionToken(user);

      res.json({
        message: 'Logged in successfully!',
        token,
        user: toPublicUser(user)
      });
    } catch (err) {
      console.error('Login error:', err.message);
      res.status(500).json({ error: 'Server error during login. Please try again.' });
    }
  }
);

// GET /api/auth/me
router.get('/me', requireAuth, (req, res) => {
  res.json({
    user: {
      id: req.user.id,
      username: req.user.username,
      email: req.user.email,
      role: req.user.role
    }
  });
});

// POST /api/auth/logout - Revoke active tokens by incrementing tokenVersion
router.post('/logout', requireAuth, async (req, res) => {
  if (!ensureDatabaseAvailable(res)) return;
  try {
    await UserRepo.incrementTokenVersion(req.user.id);
    res.json({ message: 'Logged out successfully.' });
  } catch (err) {
    console.error('Logout error:', err.message);
    res.status(500).json({ error: 'Server error during logout.' });
  }
});

// POST /api/auth/forgot-password - Generate hashed reset code and deliver via mailer
router.post(
  '/forgot-password',
  passwordResetLimiter,
  validateBody({
    emailOrUsername: {
      type: 'string',
      required: true,
      trim: true,
      maxLength: 254,
      requiredMessage: 'Please enter your registered email address or username.'
    }
  }),
  async (req, res) => {
    if (!ensureDatabaseAvailable(res)) return;
    try {
      const identifier = req.body.emailOrUsername.trim();
      const user = await UserRepo.findByLoginIdentifier(identifier);

      if (user) {
        const resetCode = String(crypto.randomInt(100000, 1000000));
        const resetHash = hashResetCode(resetCode);
        const expiresAt = new Date(Date.now() + config.security.passwordResetTtlMs);

        await PasswordResetTokenRepo.deleteAllForUser(user._id);
        await PasswordResetTokenRepo.create({
          userId: user._id,
          tokenHash: resetHash,
          expiresAt
        });

        await sendPasswordResetEmail({
          to: user.email,
          username: user.username,
          code: resetCode,
          expiresInMinutes: Math.round(config.security.passwordResetTtlMs / 60000)
        });
      }

      res.json({
        message: 'If an account matches that email or username, a verification code has been sent.'
      });
    } catch (err) {
      console.error('Forgot password error:', err.message);
      res.status(500).json({ error: 'Server error while processing password reset request.' });
    }
  }
);

// POST /api/auth/reset-password - Verify hashed code with expiry & attempt limit, single-use
router.post(
  '/reset-password',
  passwordResetLimiter,
  validateBody({
    emailOrUsername: {
      type: 'string',
      required: true,
      trim: true,
      maxLength: 254,
      requiredMessage: 'Username/Email, verification code, and new password are required.'
    },
    resetToken: {
      type: 'string',
      required: true,
      trim: true,
      minLength: 6,
      maxLength: 16,
      requiredMessage: 'Username/Email, verification code, and new password are required.'
    },
    newPassword: {
      type: 'string',
      required: true,
      minLength: config.security.passwordMinLength,
      maxLength: 128,
      requiredMessage: 'Username/Email, verification code, and new password are required.',
      minLengthMessage: `New password must be at least ${config.security.passwordMinLength} characters long.`
    }
  }),
  async (req, res) => {
    if (!ensureDatabaseAvailable(res)) return;
    try {
      const { emailOrUsername, resetToken, newPassword } = req.body;
      const identifier = emailOrUsername.trim();
      const user = await UserRepo.findByLoginIdentifier(identifier);

      if (!user) {
        return res.status(400).json({ error: 'Invalid or expired verification code.' });
      }

      const activeToken = await PasswordResetTokenRepo.findActiveByUserId(user._id);
      if (!activeToken) {
        return res.status(400).json({ error: 'Invalid or expired verification code.' });
      }

      if (activeToken.attempts >= config.security.passwordResetMaxAttempts) {
        await PasswordResetTokenRepo.markUsed(activeToken._id);
        return res.status(429).json({ error: 'Too many invalid attempts. Please request a new verification code.' });
      }

      const providedHash = hashResetCode(resetToken);
      if (!timingSafeHexEqual(activeToken.tokenHash, providedHash)) {
        const updated = await PasswordResetTokenRepo.incrementAttempts(activeToken._id);
        if (updated && updated.attempts >= config.security.passwordResetMaxAttempts) {
          await PasswordResetTokenRepo.markUsed(activeToken._id);
          return res.status(429).json({ error: 'Too many invalid attempts. Please request a new verification code.' });
        }
        return res.status(400).json({ error: 'Invalid or expired verification code.' });
      }

      const saltRounds = 10;
      const newPasswordHash = await bcrypt.hash(newPassword, saltRounds);

      await PasswordResetTokenRepo.markUsed(activeToken._id);
      const updatedUser = await UserRepo.updatePassword(user._id, newPasswordHash);
      if (!updatedUser) {
        return res.status(500).json({ error: 'Failed to update user password.' });
      }

      res.json({ message: 'Password reset successfully! You can now log in with your new password.' });
    } catch (err) {
      console.error('Reset password error:', err.message);
      res.status(500).json({ error: 'Server error during password reset.' });
    }
  }
);

// DELETE /api/auth/delete-account - Cascading deletion via AccountDeletionService (Task 1E.3)
router.delete(
  '/delete-account',
  requireAuth,
  validateBody({
    password: {
      type: 'string',
      required: true,
      maxLength: 128,
      requiredMessage: 'Password confirmation is required to delete your account.'
    }
  }),
  async (req, res) => {
    if (!ensureDatabaseAvailable(res)) return;
    try {
      const { password } = req.body;
      const user = await UserRepo.findById(req.user.id);
      if (!user) {
        return res.status(404).json({ error: 'User account not found.' });
      }

      const isPasswordValid = await bcrypt.compare(password, user.passwordHash);
      if (!isPasswordValid) {
        return res.status(400).json({ error: 'Incorrect password. Account deletion canceled.' });
      }

      const result = await AccountDeletionService.deleteAccount(user._id);
      if (!result.deleted) {
        return res.status(500).json({ error: 'Failed to delete user account. Please try again.' });
      }

      res.json({ message: 'Your account and chat history have been permanently deleted.' });
    } catch (err) {
      console.error('Delete account error:', err.message);
      res.status(500).json({ error: 'Server error during account deletion. Please try again.' });
    }
  }
);

export default router;
