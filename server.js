const express = require('express');
const multer = require('multer');
const exifParser = require('exif-parser');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));

// Create uploads directory if it doesn't exist
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
}

// Configure multer for file uploads
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, 'uploads/');
    },
    filename: (req, file, cb) => {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const employeeName = req.body.employeeName || 'unknown';
        const sanitizedName = employeeName.replace(/[^a-zA-Z0-9]/g, '_');
        cb(null, `${sanitizedName}_${timestamp}_${file.originalname}`);
    }
});

const upload = multer({ 
    storage: storage,
    limits: {
        fileSize: 10 * 1024 * 1024 // 10MB limit
    },
    fileFilter: (req, file, cb) => {
        if (file.mimetype === 'image/jpeg' || file.mimetype === 'image/jpg') {
            cb(null, true);
        } else {
            cb(new Error('Only JPEG images are allowed!'), false);
        }
    }
});

// Supabase setup
let supabase;
let supabaseAdmin;

// Check if required environment variables are present
function checkEnvironmentVariables() {
    const hasUrl = process.env.VITE_SUPABASE_URL && process.env.VITE_SUPABASE_URL !== 'your_supabase_project_url_here';
    const hasKey = process.env.VITE_SUPABASE_ANON_KEY && process.env.VITE_SUPABASE_ANON_KEY !== 'your_supabase_anon_key_here';
    // Service role key is optional for basic functionality
    return hasUrl && hasKey;
}

function initializeSupabase() {
    try {
        // Check if environment variables are configured
        if (!checkEnvironmentVariables()) {
            console.log('⚠️  Supabase credentials not configured.');
            console.log('📋 Add VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to your .env file.');
            console.log('💡 Or click "Connect to Supabase" in the top right corner for automatic setup.');
            return;
        }

        // Initialize Supabase client
        supabase = createClient(
            process.env.VITE_SUPABASE_URL,
            process.env.VITE_SUPABASE_ANON_KEY
        );
        
        // Initialize Supabase admin client for server operations if service role key is available
        if (process.env.SUPABASE_SERVICE_ROLE_KEY && process.env.SUPABASE_SERVICE_ROLE_KEY !== 'your_supabase_service_role_key_here') {
            supabaseAdmin = createClient(
                process.env.VITE_SUPABASE_URL,
                process.env.SUPABASE_SERVICE_ROLE_KEY
            );
            console.log('✅ Supabase admin client initialized');
        } else {
            console.log('⚠️  Service role key not configured - some admin features may not work');
        }
        
        console.log('✅ Supabase initialized successfully');
    } catch (error) {
        console.error('❌ Error initializing Supabase:', error.message);
        console.log('📋 Please ensure your Supabase credentials are properly configured');
    }
}

// Initialize Supabase on server start
initializeSupabase();

// Helper function to ensure Supabase resources exist
async function ensureSupabaseResources() {
    if (!supabaseAdmin) return;

    try {
        // Create the employee_checkins table if it doesn't exist
        const { error: createTableError } = await supabaseAdmin.rpc('exec_sql', {
            sql: `
                CREATE TABLE IF NOT EXISTS employee_checkins (
                    id BIGSERIAL PRIMARY KEY,
                    employee_name TEXT NOT NULL,
                    date TEXT NOT NULL,
                    time TEXT NOT NULL,
                    day_of_week TEXT NOT NULL,
                    latitude DECIMAL,
                    longitude DECIMAL,
                    photo_url TEXT,
                    created_at TIMESTAMPTZ DEFAULT NOW()
                );
                
                ALTER TABLE employee_checkins ENABLE ROW LEVEL SECURITY;
                
                DO $$ BEGIN
                    IF NOT EXISTS (
                        SELECT 1 FROM pg_policies 
                        WHERE tablename = 'employee_checkins' 
                        AND policyname = 'Allow public read access'
                    ) THEN
                        CREATE POLICY "Allow public read access"
                            ON employee_checkins
                            FOR SELECT
                            TO public
                            USING (true);
                    END IF;
                END $$;
                
                DO $$ BEGIN
                    IF NOT EXISTS (
                        SELECT 1 FROM pg_policies 
                        WHERE tablename = 'employee_checkins' 
                        AND policyname = 'Allow public insert access'
                    ) THEN
                        CREATE POLICY "Allow public insert access"
                            ON employee_checkins
                            FOR INSERT
                            TO public
                            WITH CHECK (true);
                    END IF;
                END $$;
            `
        });
        
        if (createTableError) {
            console.log('⚠️  Could not create table via RPC, trying alternative method...');
            
            // Alternative: Try to create table using individual queries
            const { error: tableError } = await supabaseAdmin
                .from('employee_checkins')
                .select('id')
                .limit(1);
                
            if (tableError && tableError.code === 'PGRST116') {
                console.log('📋 Table does not exist. Please run the migration manually:');
                console.log('1. Go to your Supabase dashboard');
                console.log('2. Navigate to SQL Editor');
                console.log('3. Run the SQL from supabase/migrations/create_employee_checkins_system.sql');
            }
        } else {
            console.log('✅ Database table created/verified successfully');
        }

        // Check and create storage bucket if it doesn't exist
        const { data: buckets, error: bucketsError } = await supabaseAdmin.storage.listBuckets();
        
        if (!bucketsError) {
            const bucketExists = buckets.some(bucket => bucket.name === 'construction-photos');
            
            if (!bucketExists) {
                console.log('📦 Creating construction-photos storage bucket...');
                const { error: createBucketError } = await supabaseAdmin.storage.createBucket('construction-photos', {
                    public: true
                });
                
                if (createBucketError) {
                    console.error('❌ Error creating storage bucket:', createBucketError);
                } else {
                    console.log('✅ Storage bucket created successfully');
                }
            }
        }
    } catch (error) {
        console.error('❌ Error ensuring Supabase resources:', error);
    }
}

// Helper function to extract EXIF data from image
function extractExifData(filePath) {
    try {
        // Check if file exists and is readable
        if (!fs.existsSync(filePath)) {
            console.log('File does not exist for EXIF extraction');
            return { latitude: null, longitude: null, dateTime: null };
        }

        const buffer = fs.readFileSync(filePath);
        
        // Check if buffer is valid and has minimum JPEG header
        if (buffer.length < 10 || buffer[0] !== 0xFF || buffer[1] !== 0xD8) {
            console.log('Invalid JPEG file format');
            return { latitude: null, longitude: null, dateTime: null };
        }
        
        const parser = exifParser.create(buffer);
        const result = parser.parse();
        
        let latitude = null;
        let longitude = null;
        
        if (result.tags && result.tags.GPSLatitude && result.tags.GPSLongitude) {
            latitude = result.tags.GPSLatitude;
            longitude = result.tags.GPSLongitude;
            
            // Handle GPS reference (N/S for latitude, E/W for longitude)
            if (result.tags.GPSLatitudeRef === 'S') latitude = -latitude;
            if (result.tags.GPSLongitudeRef === 'W') longitude = -longitude;
        }
        
        return {
            latitude,
            longitude,
            dateTime: result.tags.DateTime ? new Date(result.tags.DateTime * 1000) : null
        };
    } catch (error) {
        console.log('Could not extract EXIF data (this is normal for many images):', error.message);
        return { latitude: null, longitude: null, dateTime: null };
    }
}

// Helper function to upload file to Supabase Storage
async function uploadToSupabaseStorage(filePath, fileName) {
    try {
        if (!supabase) {
            throw new Error('Supabase not initialized');
        }

        // Read the file
        const fileBuffer = fs.readFileSync(filePath);
        
        // Upload to Supabase Storage
        const { data, error } = await supabase.storage
            .from('construction-photos')
            .upload(`photos/${fileName}`, fileBuffer, {
                contentType: 'image/jpeg',
                upsert: false
            });

        if (error) {
            throw error;
        }

        // Get public URL
        const { data: publicUrlData } = supabase.storage
            .from('construction-photos')
            .getPublicUrl(`photos/${fileName}`);

        return publicUrlData.publicUrl;
    } catch (error) {
        console.error('Error uploading to Supabase Storage:', error);
        return null;
    }
}

// Helper function to add data to Supabase database
async function addToSupabaseDatabase(data) {
    try {
        if (!supabase) {
            console.log('⚠️  Supabase not initialized. Data not logged to database.');
            return;
        }

        const { error } = await supabase
            .from('employee_checkins')
            .insert([
                {
                    employee_name: data.employeeName,
                    date: data.date,
                    time: data.time,
                    day_of_week: data.dayOfWeek,
                    latitude: data.latitude,
                    longitude: data.longitude,
                    photo_url: data.photoUrl
                }
            ]);

        if (error) {
            throw error;
        }

        console.log('✅ Data added to Supabase database successfully');
    } catch (error) {
        console.error('❌ Error adding to Supabase database:', error);
        throw error;
    }
}

// Routes

// Serve login page
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Serve upload page
app.get('/upload', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'upload.html'));
});

// Admin page to view Supabase data
app.get('/admin', (req, res) => {
    const supabaseUrl = process.env.VITE_SUPABASE_URL;
    const projectRef = supabaseUrl ? supabaseUrl.split('//')[1].split('.')[0] : 'your-project';
    const dashboardUrl = `https://supabase.com/dashboard/project/${projectRef}/editor`;
    
    res.send(`
        <!DOCTYPE html>
        <html>
        <head>
            <title>Admin - Construction Site Logger</title>
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <style>
                body {
                    font-family: Arial, sans-serif;
                    max-width: 800px;
                    margin: 0 auto;
                    padding: 20px;
                    background-color: #f5f5f5;
                }
                .container {
                    background: white;
                    padding: 30px;
                    border-radius: 10px;
                    box-shadow: 0 2px 10px rgba(0,0,0,0.1);
                    text-align: center;
                }
                .btn {
                    display: inline-block;
                    background-color: #10b981;
                    color: white;
                    padding: 12px 24px;
                    text-decoration: none;
                    border-radius: 5px;
                    font-size: 16px;
                    margin: 10px;
                }
                .btn:hover {
                    background-color: #059669;
                }
                .btn-secondary {
                    background-color: #6b7280;
                }
                .btn-secondary:hover {
                    background-color: #4b5563;
                }
                .info {
                    background: #f0f9ff;
                    padding: 20px;
                    border-radius: 8px;
                    margin: 20px 0;
                    border-left: 4px solid #0ea5e9;
                }
            </style>
        </head>
        <body>
            <div class="container">
                <h1>🏗️ Admin Dashboard</h1>
                <p>View all employee check-ins and uploaded photos in real-time.</p>
                
                <div class="info">
                    <h3>📊 Database Access</h3>
                    <p>Access your Supabase dashboard to view the <strong>employee_checkins</strong> table with all logged data.</p>
                </div>
                
                <a href="${dashboardUrl}" target="_blank" class="btn">📊 Open Supabase Dashboard</a>
                <a href="/" class="btn btn-secondary">🏠 Back to Login</a>
                
                <div class="info">
                    <h3>📋 Setup Instructions</h3>
                    <p>If you haven't set up your database yet, click "Connect to Supabase" in the top right corner of this page.</p>
                </div>
            </div>
        </body>
        </html>
    `);
});

// Handle photo upload and data logging
app.post('/upload', upload.single('photo'), async (req, res) => {
    try {
        if (!supabase) {
            return res.status(500).json({ 
                error: 'Database not configured. Please click "Connect to Supabase" in the top right corner to set up your database, then try again.' 
            });
        }

        const { employeeName, latitude: browserLat, longitude: browserLng } = req.body;
        
        if (!employeeName) {
            return res.status(400).json({ error: 'Employee name is required' });
        }

        if (!req.file) {
            return res.status(400).json({ error: 'Photo is required' });
        }

        // Extract EXIF data from uploaded image
        const exifData = extractExifData(req.file.path);
        
        // Use EXIF GPS data if available, otherwise use browser geolocation
        let latitude = exifData.latitude;
        let longitude = exifData.longitude;
        
        if (!latitude && !longitude && browserLat && browserLng) {
            latitude = parseFloat(browserLat);
            longitude = parseFloat(browserLng);
        }

        // Upload photo to Supabase Storage
        const photoUrl = await uploadToSupabaseStorage(req.file.path, req.file.filename);

        // Prepare data for Supabase database
        const now = new Date();
        const data = {
            employeeName,
            date: now.toLocaleDateString(),
            time: now.toLocaleTimeString(),
            dayOfWeek: now.toLocaleDateString('en-US', { weekday: 'long' }),
            latitude: latitude ? latitude.toFixed(6) : null,
            longitude: longitude ? longitude.toFixed(6) : null,
            photoUrl
        };

        // Add data to Supabase database
        await addToSupabaseDatabase(data);

        // Clean up local file after upload
        fs.unlink(req.file.path, (err) => {
            if (err) console.error('Error deleting local file:', err);
        });

        res.json({
            success: true,
            message: 'Check-in recorded successfully!',
            data: data
        });

    } catch (error) {
        console.error('Upload error:', error);
        
        // Provide more specific error messages
        let errorMessage = 'Failed to process upload';
        let errorDetails = error.message;
        
        if (error.message.includes('Bucket not found')) {
            errorMessage = 'Storage not configured';
            errorDetails = 'Please ensure the construction-photos bucket exists in your Supabase Storage';
        } else if (error.code === 'PGRST205') {
            errorMessage = 'Database not configured';
            errorDetails = 'Please create the employee_checkins table in your Supabase database';
        }
        
        res.status(500).json({ 
            error: errorMessage,
            details: errorDetails
        });
    }
});

// Error handling middleware
app.use((error, req, res, next) => {
    if (error instanceof multer.MulterError) {
        if (error.code === 'LIMIT_FILE_SIZE') {
            return res.status(400).json({ error: 'File too large. Maximum size is 10MB.' });
        }
    }
    res.status(500).json({ error: error.message });
});

// Start server
async function startApplication() {
    if (!checkEnvironmentVariables()) {
        console.log('⚠️  Please click "Connect to Supabase" in the top right to set up your database!');
    } else {
        // Ensure Supabase resources exist before starting server
        console.log('🔧 Setting up Supabase resources...');
        await ensureSupabaseResources();
        console.log('✅ Supabase resources ready');
    }
    
    app.listen(PORT, () => {
        console.log(`🏗️ Construction Site Logger running on http://localhost:${PORT}`);
        console.log(`📊 Admin dashboard: http://localhost:${PORT}/admin`);
        console.log('✅ Server initialization complete');
    });
}

// Start the application
startApplication().catch(error => {
    console.error('❌ Failed to start application:', error);
    process.exit(1);
});