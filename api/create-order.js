import Razorpay from 'razorpay';

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    try {
        const keyId = process.env.RAZORPAY_KEY_ID;
        const keySecret = process.env.RAZORPAY_KEY_SECRET;

        if (!keyId || !keySecret) {
            return res.status(500).json({ 
                error: 'Razorpay credentials not configured on server.'
            });
        }

        const { amount, currency = 'INR', receipt = `receipt_${Date.now()}`, notes } = req.body;

        if (!amount || amount < 100) {
            return res.status(400).json({ error: 'Amount must be at least 100 paise (₹1)' });
        }

        const razorpay = new Razorpay({
            key_id: keyId,
            key_secret: keySecret,
        });

        // Razorpay allows up to 15 note fields, each string max 256 chars
        const sanitizedNotes = {};
        if (notes && typeof notes === 'object' && !Array.isArray(notes)) {
            Object.entries(notes).slice(0, 15).forEach(([k, v]) => {
                if (v !== undefined && v !== null) {
                    sanitizedNotes[String(k).slice(0, 64)] = String(v).slice(0, 256);
                }
            });
        }

        const options = {
            amount: amount, // amount in the smallest currency unit (paise)
            currency: currency,
            receipt: receipt,
            ...(Object.keys(sanitizedNotes).length > 0 ? { notes: sanitizedNotes } : {})
        };

        const order = await razorpay.orders.create(options);

        if (!order) {
            return res.status(500).json({ error: 'Some error occurred while creating order' });
        }

        return res.status(200).json(order);
    } catch (error) {
        console.error('Error creating Razorpay order:', error);
        return res.status(500).json({ error: error.message || 'Internal Server Error' });
    }
}
