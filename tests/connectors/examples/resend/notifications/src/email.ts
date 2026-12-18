import { Resend } from 'resend';
export const sender = process.env.EMAIL_FROM_ADDRESS;
export const client = new Resend(process.env.RESEND_API_KEY);
