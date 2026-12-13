// --- Database Client Configuration ---
const SUPABASE_URL = "https://sgfbyszvsfebzcxxjlvc.supabase.co";
const SUPABASE_KEY = "sb_publishable_n0V0owGDLWp9W4ZtUOWyag_M3RQ7e10";
const supabaseClient = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

// --- GLOBAL APP STATE (Data Isolation Tracker) ---
const appState = {
    activeProfileId: null,
    allowedProfileIds: []
};

// --- Database Operations (Layer with End-to-End Isolation) ---
const appDatabase = {
    // Users
    saveUser: async function(user) {
        const { data, error } = await supabaseClient.from('tempo_users').insert([user]).select();
        if (error) console.error("Save User Error:", error.message);
        return { data, error };
    },
    getUser: async function(phone, role) {
        const { data, error } = await supabaseClient.from('tempo_users').select('*').eq('phone', phone).eq('role', role);
        if (error) console.error("Get User Error:", error.message);
        return data || [];
    },
    
    // Deletes user and explicitly cascades deletes to all profiles, health profiles, activity logs, and alerts associated with this user.
    deleteUserAndData: async function(phone, role) {
        try {
            // 1. Fetch all profiles where this phone is a family member
            const { data: profiles, error: profileErr } = await supabaseClient.from('tempo_profiles').select('*');
            if (profileErr) { console.error("Error fetching profiles for deletion:", profileErr.message); return; }
            
            const linkedProfiles = profiles.filter(p => p.family_members && p.family_members.some(f => f.phone === phone));
            const linkedProfileIds = linkedProfiles.map(p => p.id);

            // 2. Cascade delete all linked data tied to these Care Focus profiles
            for (let pid of linkedProfileIds) {
                // Delete Health Profiles
                await supabaseClient.from('tempo_health_profiles').delete().eq('profile_id', pid);
                // Delete Activity Logs
                await supabaseClient.from('tempo_activity_log').delete().eq('profile_id', pid);
                // Delete Care Focus Profile itself
                await supabaseClient.from('tempo_profiles').delete().eq('id', pid);
            }

            // 3. Delete Alerts sent specifically to this user
            await supabaseClient.from('tempo_alerts').delete().eq('recipient_phone', phone);

            // 4. Delete the User's actual account
            const { error: userErr } = await supabaseClient.from('tempo_users').delete().eq('phone', phone).eq('role', role);
            if (userErr) console.error("Delete User Error:", userErr.message);
            
        } catch (err) {
            console.error("Error in cascaded delete operation:", err);
        }
    },

    // Care Focus Profiles
    saveProfile: async function(profile) {
        const { data, error } = await supabaseClient.from('tempo_profiles').insert([{
            id: profile.id,
            name: profile.name,
            age: parseInt(profile.age),
            gender: profile.gender,
            phone: profile.phone,
            emergency: profile.emergency,
            photo_data: profile.photoData,
            family_members: profile.familyMembers
        }]).select();
        if (error) console.error("Save Profile Error:", error.message);
        return { data, error };
    },
    getProfiles: async function() {
        const { data, error } = await supabaseClient.from('tempo_profiles').select('*').order('created_at', { ascending: false });
        if (error) { console.error("Fetch Profiles Error:", error.message); return []; }
        
        // Data Isolation logic: Admin sees all, User sees only their linked profiles
        if (appAuth.currentSelectedRole === 'Admin') return data;
        return data.filter(p => p.family_members && p.family_members.some(f => f.phone === appAuth.currentUserPhone));
    },
    deleteProfile: async function(id) {
        const { error } = await supabaseClient.from('tempo_profiles').delete().eq('id', id);
        if (error) console.error("Delete Profile Error:", error.message);
    },

    // Health Profiles
    saveHealthProfile: async function(healthData) {
        const { data, error } = await supabaseClient.from('tempo_health_profiles').insert([healthData]).select();
        if (error) console.error("Save Health Profile Error:", error.message);
        return { data, error };
    },
    getHealthProfiles: async function() {
        const { data, error } = await supabaseClient.from('tempo_health_profiles').select('*').order('created_at', { ascending: false });
        if (error) { console.error("Fetch Health Profiles Error:", error.message); return []; }

        // Data Isolation
        if (appAuth.currentSelectedRole === 'Admin') return data;
        return data.filter(h => appState.allowedProfileIds.includes(h.profile_id));
    },

    // Activity Logs. Errors are thrown (not swallowed) so the timeline can show them and retry.
    logActivity: async function(entry) {
        // Every activity must belong to a linked Care Focus person; the stored ID keeps the database's own type.
        const ownerId = appState.allowedProfileIds.find(id => String(id) === String(entry?.profile_id));
        if (ownerId === undefined) throw new Error("Select the person using this sensor before recording activities.");
        const row = { id: entry.id, profile_id: ownerId, activity: entry.activity, created_at: entry.created_at };
        const { data, error } = await supabaseClient.from('tempo_activity_log').insert([row]).select();
        if (error) { console.error("Log Activity Error:", error.message); throw error; }
        return (data && data[0]) || row;
    },
    // Family check of one recorded activity (Timeline). kind: 'correct' | 'corrected' | 'rejected' | null (undo).
    verifyActivity: async function(row, kind, actual) {
        const ownerId = appState.allowedProfileIds.find(id => String(id) === String(row?.profile_id));
        if (ownerId === undefined) throw new Error('You can only check activities of people linked to your account.');
        const original = row.original_activity || row.activity;
        const changes = kind === null
            ? { verification: null, activity: original, original_activity: null, verified_by: null, verified_at: null }
            : { verification: kind, activity: kind === 'corrected' ? actual : original,
                original_activity: kind === 'corrected' ? original : null,
                verified_by: appAuth.currentSelectedRole === 'Admin' ? 'Admin' : appAuth.currentUserPhone,
                verified_at: new Date().toISOString() };
        const { data, error } = await supabaseClient.from('tempo_activity_log').update(changes)
            .eq('id', row.id).eq('profile_id', ownerId).select();
        if (error) { console.error('Verify Activity Error:', error.message); throw error; }
        if (!data || !data.length) throw new Error('The record was not found or could not be changed.');
        return data[0];
    },
    getActivityLogs: async function(limit = 35, profileId) {
        // Data Isolation: only a linked person's records are ever requested from the database.
        const ownerId = appState.allowedProfileIds.find(id => String(id) === String(profileId));
        if (ownerId === undefined) return [];
        const { data, error } = await supabaseClient.from('tempo_activity_log').select('*')
            .eq('profile_id', ownerId).order('created_at', { ascending: false }).order('id', { ascending: false }).limit(limit);
        if (error) { console.error("Fetch Activity Logs Error:", error.message); throw error; }
        return data || [];
    },

    // Alerts
    saveAlert: async function(alertData) {
        const { error } = await supabaseClient.from('tempo_alerts').insert([alertData]);
        if (error) console.error("Save Alert Error:", error.message);
    },
    getAlerts: async function() {
        const { data, error } = await supabaseClient.from('tempo_alerts').select('*').order('created_at', { ascending: false });
        if (error) { console.error("Fetch Alerts Error:", error.message); return []; }

        // Data Isolation by mapped recipient phone
        if (appAuth.currentSelectedRole === 'Admin') return data;
        return data.filter(a => a.recipient_phone === appAuth.currentUserPhone);
    }
};

// --- App State Initializer ---
async function refreshAppState() {
    const profiles = await appDatabase.getProfiles();
    appState.allowedProfileIds = profiles.map(p => p.id);
    // The timeline keeps a still-linked selection, auto-selects a single person, and otherwise asks rather than guessing.
    activityTimeline.setProfiles(profiles);
}

// --- Sidebar & App Navigation Logic ---
const menuToggleBtn = document.getElementById('menuToggleBtn');
const sidebarMenu = document.getElementById('sidebarMenu');
const sidebarOverlay = document.getElementById('sidebarOverlay');
const closeSidebarBtn = document.getElementById('closeSidebar');

function toggleSidebar() {
    sidebarMenu.classList.toggle('open');
    sidebarOverlay.classList.toggle('active');
}

menuToggleBtn.addEventListener('click', toggleSidebar);
closeSidebarBtn.addEventListener('click', toggleSidebar);
sidebarOverlay.addEventListener('click', toggleSidebar);

const appNav = {
    hideAllSections: function() {
        document.querySelectorAll('.view-section').forEach(s => s.style.display = 'none');
        document.querySelectorAll('.nav-item').forEach(nav => nav.classList.remove('active'));
    },

    goToHome: function() {
        this.hideAllSections();
        document.getElementById('topNav').style.display = 'flex';
        document.getElementById('bottomNav').style.display = 'flex';
        document.getElementById('viewDashboard').style.display = 'block';
        document.querySelectorAll('.nav-item').forEach(nav => nav.classList.remove('active'));
        document.querySelector('.nav-item[data-target="viewDashboard"]').classList.add('active');
        // first time on the dashboard after login: reconnect to the paired device
        if (typeof linkUI !== 'undefined' && !linkUI._auto) { linkUI._auto = true; linkUI.autoConnect(); }
    },

    startOnboarding: function() {
        this.hideAllSections();
        document.getElementById('topNav').style.display = 'none';
        document.getElementById('bottomNav').style.display = 'none';
        document.getElementById('viewWizardForms').style.display = 'block';
        onboardingWizard.reset();
        photoHandler.reset();
    },

    cancelOnboarding: async function() {
        const profiles = await appDatabase.getProfiles();
        if (profiles.length === 0) {
            appAuth.logout();
            document.getElementById('tabLogin').click();
        } else {
            this.goToHome();
        }
    },

    openAdminDashboard: function() {
        if(sidebarMenu.classList.contains('open')) toggleSidebar();
        this.hideAllSections();
        document.getElementById('viewAdminDashboard').style.display = 'block';
        this.renderAdminDashboardContent();
    },

    openDoctorReport: function() {
        if(sidebarMenu.classList.contains('open')) toggleSidebar();
        this.hideAllSections();
        document.getElementById('viewDoctorReport').style.display = 'block';
        doctorReport.open().catch(e => doctorReport.message(e.message || 'The people list could not be loaded.', 'error'));
    },

    openAlerts: function() {
        if(sidebarMenu.classList.contains('open')) toggleSidebar();
        this.hideAllSections();
        document.getElementById('viewAlerts').style.display = 'block';
        appAlerts.renderAlerts();
    },

    openSettings: function() {
        if(sidebarMenu.classList.contains('open')) toggleSidebar();
        this.hideAllSections();
        document.getElementById('viewSettings').style.display = 'block';

        // Toggle Admin DB Access Icon visibility
        if (appAuth.currentSelectedRole === 'Admin') {
            document.getElementById('adminDbAccess').style.display = 'flex';
        } else {
            document.getElementById('adminDbAccess').style.display = 'none';
        }
    },

    deleteProfile: async function(id) {
        if (confirm("Are you sure you want to delete this profile from the database?")) {
            await appDatabase.deleteProfile(id);
            await refreshAppState();
            if (document.getElementById('viewAdminDashboard').style.display === 'block') {
                this.renderAdminDashboardContent();
            } else if (document.getElementById('viewProfile').style.display === 'block') {
                loadProfiles();
            }
        }
    },

    renderAdminDashboardContent: async function() {
        const container = document.getElementById('adminDashboardContent');
        container.innerHTML = "<p class='text-muted'>Loading records from Database...</p>";
        const profiles = await appDatabase.getProfiles();

        if(profiles.length === 0) {
            container.innerHTML = "<div class='card glass-panel'><p class='text-muted'>No registered profiles in the database yet.</p></div>";
            return;
        }

        container.innerHTML = profiles.map(p => `
            <div class="card glass-panel pop-in" style="border-left: 4px solid var(--accent-blue); position: relative;">
                <button class="del-btn hover-scale" style="position: absolute; top: 15px; right: 15px;" onclick="appNav.deleteProfile(${p.id})">
                    <i class="fa-solid fa-trash"></i>
                </button>
                <div style="display: flex; align-items: center; gap: 15px; margin-bottom: 15px; padding-right: 40px;">
                    <div class="icon-circle glow-blue" style="width: 55px; height: 55px; font-size: 1.6rem; overflow: hidden; padding: 0; border: 2px solid rgba(255,255,255,0.1);">
                        ${p.photo_data ? `<img src="${p.photo_data}" style="width: 100%; height: 100%; object-fit: cover;">` : `<i class="fa-solid fa-user"></i>`}
                    </div>
                    <div>
                        <h3 style="margin: 0; font-size: 1.2rem; font-weight: 800;" class="text-gradient-blue-purple">${p.name}</h3>
                        <p style="margin: 0; color: var(--text-muted); font-size: 0.95rem;">Age: ${p.age} | ${p.gender}</p>
                    </div>
                </div>
                <div class="form-row" style="padding: 8px 0; border: none; margin: 0;">
                    <span class="text-muted"><i class="fa-solid fa-phone text-blue"></i> Phone</span>
                    <span class="text-main font-weight: 600;">${p.phone || 'N/A'}</span>
                </div>
                <div class="form-row" style="padding: 8px 0; border: none; margin: 0;">
                    <span class="text-muted"><i class="fa-solid fa-truck-medical text-red"></i> Emergency</span>
                    <span class="text-red" style="font-weight: 700;">${p.emergency}</span>
                </div>

                <h4 style="margin: 20px 0 10px 0; color: var(--text-muted); font-size: 0.9rem; text-transform: uppercase; letter-spacing: 1px;">Care Family (${p.family_members ? p.family_members.length : 0})</h4>
                ${p.family_members && p.family_members.length > 0 ? p.family_members.map(f => `
                    <div class="family-member-item hover-scale-subtle">
                        <div>
                            <strong class="text-main">${f.name}</strong> <span class="text-cyan" style="font-size: 0.8rem; background: rgba(6,182,212,0.1); padding: 2px 6px; border-radius: 4px; margin-left: 5px;">${f.relation}</span>
                        </div>
                        <span style="color: var(--accent-purple); font-size: 0.95rem; font-weight: 600;">${f.phone}</span>
                    </div>
                `).join('') : '<p class="text-muted" style="font-size: 0.9rem; font-style: italic;">None added.</p>'}
            </div>
        `).join('');
    }
};

// --- Photo Upload Handler ---
const photoHandler = {
    hasPermission: false,
    base64Data: null,

    requestPermission: function() {
        if (this.hasPermission) {
            document.getElementById('cfPhotoInput').click();
        } else {
            document.getElementById('permissionOverlay').classList.add('active');
        }
    },
    denyPermission: function() {
        document.getElementById('permissionOverlay').classList.remove('active');
        alert("Permission denied.");
    },
    grantPermission: function() {
        this.hasPermission = true;
        document.getElementById('permissionOverlay').classList.remove('active');
        document.getElementById('cfPhotoInput').click();
    },
    handleFile: function(event) {
        const file = event.target.files[0];
        if (file) {
            const reader = new FileReader();
            reader.onload = (e) => {
                this.base64Data = e.target.result;
                const preview = document.getElementById('cfPhotoPreview');
                preview.src = this.base64Data;
                preview.style.display = 'block';
                document.getElementById('cfPhotoIcon').style.display = 'none';
                document.getElementById('cfPhotoEditOverlay').classList.add('active');
                document.getElementById('cfPhotoText').innerText = 'Change Photo';
                document.getElementById('cfPhotoDeleteBtn').style.display = 'flex';
            };
            reader.readAsDataURL(file);
        }
    },
    removePhoto: function() {
        this.base64Data = null;
        document.getElementById('cfPhotoInput').value = '';
        const preview = document.getElementById('cfPhotoPreview');
        preview.style.display = 'none';
        preview.src = '';
        document.getElementById('cfPhotoIcon').style.display = 'block';
        document.getElementById('cfPhotoEditOverlay').classList.remove('active');
        document.getElementById('cfPhotoText').innerText = 'Add Photo';
        document.getElementById('cfPhotoDeleteBtn').style.display = 'none';
    },
    reset: function() {
        this.removePhoto();
    }
};

// --- Alerts and SMS Simulation ---
const appAlerts = {
    triggerSimulatedAlert: async function() {
        const messages = [
            "Prolonged inactivity detected in the bathroom.",
            "Abnormal Stand-to-Sit pattern identified (Possible Fall).",
            "Unusual exit activity during nighttime hours."
        ];
        const randomMessage = messages[Math.floor(Math.random() * messages.length)];
        const notifyPhone = appAuth.currentUserPhone || "+1 (555) 000-0000";

        const newAlert = {
            id: Date.now(),
            message: randomMessage,
            recipient_phone: notifyPhone
        };
        await appDatabase.saveAlert(newAlert);

        alert(`🚨 AUTOMATIC ALERT SMS DISPATCHED 🚨\n\nSent to: ${notifyPhone}\nMessage: "TEMPO Care Alert - ${randomMessage}"`);
        this.renderAlerts();
    },

    renderAlerts: async function() {
        const alerts = await appDatabase.getAlerts();
        const container = document.getElementById('alertsContainer');

        if(alerts.length === 0) {
            container.innerHTML = "<p class='text-muted' style='text-align:center; padding: 20px 0;'>No unusual activity detected.</p>";
            return;
        }

        container.innerHTML = alerts.map(a => `
            <div class="alert-item pop-in">
                <div class="alert-icon"><i class="fa-solid fa-triangle-exclamation"></i></div>
                <div style="flex:1;">
                    <strong style="color: #f8fafc; font-size: 1.05rem;">${a.message}</strong><br>
                    <small class="text-muted">${new Date(a.created_at).toLocaleString()}</small>
                </div>
                <span class="sms-badge"><i class="fa-solid fa-check-double"></i> SMS Sent</span>
            </div>
        `).join('');
    }
};

// --- Wizard Form: Care Focus Profiles ---
const onboardingWizard = {
    tempFamily: [],
    tempFocuses: [],
    currentFocusId: null,

    addCareFocus: function(isFinal = false) {
        const name = document.getElementById('cfName').value.trim();
        
        if(!name && !isFinal) return;
        if(!name) { alert("Please provide the full name for the Care Focus."); return; }
        
        const focusData = {
            id: Date.now() + Math.floor(Math.random() * 1000),
            name: name,
            age: document.getElementById('cfAge').value,
            gender: document.getElementById('cfGender').value,
            phone: document.getElementById('cfPhone').value,
            emergency: document.getElementById('cfEmergency').value,
            photoData: photoHandler.base64Data,
            familyMembers: this.tempFamily
        };

        this.tempFocuses.push(focusData);
        this.renderFocusList();

        document.getElementById('cfName').value = '';
        document.getElementById('cfAge').value = '';
        document.getElementById('cfGender').value = '';
        document.getElementById('cfPhone').value = '';
        document.getElementById('cfEmergency').value = '';
        photoHandler.reset();
    },
    removeCareFocus: function(index) {
        this.tempFocuses.splice(index, 1);
        this.renderFocusList();
    },
    renderFocusList: function() {
        const container = document.getElementById('addedFocusMembers');
        if(this.tempFocuses.length === 0) {
            container.innerHTML = "";
            return;
        }
        container.innerHTML = this.tempFocuses.map((f, index) => `
            <div class="family-member-item pop-in" style="border-left: 4px solid var(--accent-purple);">
                <div>
                    <strong class="text-main" style="font-size: 1.1rem;">${f.name}</strong> <span class="text-muted">(Age: ${f.age} | ${f.gender})</span><br>
                    <small style="color: var(--accent-red); margin-top: 5px; display: inline-block; font-weight: 600;"><i class="fa-solid fa-truck-medical"></i> ${f.emergency}</small>
                </div>
                <button class="del-btn hover-scale" onclick="onboardingWizard.removeCareFocus(${index})"><i class="fa-solid fa-trash"></i></button>
            </div>
        `).join('');
    },
    
    saveAll: async function() {
        if (document.getElementById('cfName').value.trim() !== '') {
            this.addCareFocus(true);
        }

        if (this.tempFocuses.length === 0) {
            alert("Please register at least one Care Focus (Person to be monitored).");
            return;
        }

        for (let focus of this.tempFocuses) {
            const { error } = await appDatabase.saveProfile(focus);
            if (error) {
                alert("Error saving profile to the database: " + error.message);
                return;
            }
        }

        this.currentFocusId = this.tempFocuses[0].id;

        // Force a state refresh so the new profile is immediately active
        await refreshAppState();

        alert("Profiles successfully saved to the database! Please complete the baseline Health Profile.");
        document.getElementById('wizardStepFocus').style.display = 'none';
        healthWizard.showStep(1);
    },
    reset: function() {
        document.getElementById('cfName').value = '';
        document.getElementById('cfAge').value = '';
        document.getElementById('cfGender').value = '';
        document.getElementById('cfPhone').value = '';
        document.getElementById('cfEmergency').value = '';
        
        this.tempFocuses = [];
        this.currentFocusId = null;
        this.renderFocusList();
        
        document.getElementById('wizardStepFocus').style.display = 'block';
    }
};

// --- Wizard Form: Health Profile ---
const healthWizard = {
    currentStep: 1,
    issueCount: 0,

    showStep: function(step) {
        for(let i = 1; i <= 5; i++) {
            const el = document.getElementById('healthStep' + i);
            if (i === step) {
                el.style.display = 'block';
                // Trigger re-animation
                el.classList.remove('fade-in-up');
                void el.offsetWidth; 
                el.classList.add('fade-in-up');
            } else {
                el.style.display = 'none';
            }
        }
        this.currentStep = step;
        window.scrollTo(0, 0);
    },
    nextStep: function() {
        if(this.currentStep < 5) this.showStep(this.currentStep + 1);
    },
    prevStep: function() {
        if(this.currentStep > 1) {
            this.showStep(this.currentStep - 1);
        } else if (this.currentStep === 1) {
            document.getElementById('healthStep1').style.display = 'none';
            document.getElementById('wizardStepFocus').style.display = 'block';
        }
    },
    addOtherIssue: function() {
        this.issueCount++;
        const container = document.getElementById('additionalIssuesContainer');
        const inputDiv = document.createElement('div');
        inputDiv.style.marginBottom = '12px';
        inputDiv.className = 'pop-in';
        inputDiv.innerHTML = `<input type="text" class="input-field dynamic-other-issue glow-focus" placeholder="Describe issue #${this.issueCount}" style="margin-bottom:0;">`;
        container.appendChild(inputDiv);
    },
    saveProfile: async function() {
        const fracParts = Array.from(document.querySelectorAll('#hpFracParts input:checked')).map(el => el.value);
        const knees = Array.from(document.querySelectorAll('#hpKnees input:checked')).map(el => el.value);
        const otherIssues = Array.from(document.querySelectorAll('.dynamic-other-issue')).map(el => el.value).filter(Boolean);

        const healthData = {
            profile_id: onboardingWizard.currentFocusId,
            has_diabetes: document.getElementById('hpDiabetes').checked,
            hba1c: document.getElementById('hpHba1c').value || null,
            sugar_fasting: document.getElementById('hpSugarFast').value || null,
            sugar_postprandial: document.getElementById('hpSugarPost').value || null,
            takes_diab_med: document.getElementById('hpDiabMed').checked,
            diab_med_name: document.getElementById('hpDiabMedName').value || null,
            diab_med_freq: document.getElementById('hpDiabMedFreq').value,
            has_bp: document.getElementById('hpBP').checked,
            bp_systolic: document.getElementById('hpBPSystolic').value || null,
            bp_diastolic: document.getElementById('hpBPDiastolic').value || null,
            bp_last_check: document.getElementById('hpBPDate').value || null,
            takes_bp_med: document.getElementById('hpBPMed').checked,
            bp_med_name: document.getElementById('hpBPMedName').value || null,
            bp_med_freq: document.getElementById('hpBPMedFreq').value,
            has_fracture: document.getElementById('hpFrac').checked,
            fracture_parts: fracParts,
            has_metal_implant: document.getElementById('hpMetal').checked,
            metal_implant_details: document.getElementById('hpMetalDetails').value || null,
            has_mobility_issue: document.getElementById('hpMob').checked,
            mobility_knees: knees,
            sitting_standing_difficulty: document.getElementById('hpDiffSitStand').checked,
            bathroom_assistance: document.getElementById('hpBathAssist').checked,
            caregiver_present: document.getElementById('hpCaregiver').checked,
            has_sleep_issue: document.getElementById('hpSleepIssues').checked,
            sleep_duration: parseInt(document.getElementById('hpSleepHours').value) || 6,
            night_bathroom_frequency: parseInt(document.getElementById('hpNightVisits').value) || 2,
            has_memory_issue: document.getElementById('hpMemory').checked,
            relevant_notes: document.getElementById('hpNotes').value || null,
            other_issues: otherIssues
        };

        const { error } = await appDatabase.saveHealthProfile(healthData);
        if (error) {
            alert("Warning: Error saving health profile: " + error.message);
        } else {
            alert("Health Profile successfully registered in the database!");
        }
        appNav.goToHome();
    }
};

// --- Authentication Layer ---
const appAuth = {
    currentSelectedRole: 'Admin',
    currentUserPhone: null,
    extraFamilyCount: 0,

    showAuthScreen: function(role) {
        this.currentSelectedRole = role;
        document.getElementById('welcomeScreen').style.display = 'none';
        
        const authScreen = document.getElementById('authScreen');
        authScreen.style.display = 'block';
        
        document.getElementById('authRoleTitle').innerText = role + ' Access';
        
        if (role === 'Admin') {
            document.getElementById('tabSignup').style.display = 'none';
            document.getElementById('tabLogin').click();
            document.getElementById('authTabs').style.justifyContent = 'center'; 
            document.getElementById('loginPhone').placeholder = "Enter Developer Admin ID";
        } else {
            document.getElementById('tabSignup').style.display = 'block';
            document.getElementById('authTabs').style.justifyContent = 'space-between';
            document.getElementById('loginPhone').placeholder = "Mobile Number / Email";
            document.getElementById('tabLogin').click();
        }
    },
    showWelcomeScreen: function() {
        document.getElementById('authScreen').style.display = 'none';
        
        const ws = document.getElementById('welcomeScreen');
        ws.style.display = 'block';
        ws.classList.remove('pop-in');
        void ws.offsetWidth;
        ws.classList.add('pop-in');
    },

    toggleOtherRelation: function(selectElem, targetId) {
        const targetInput = document.getElementById(targetId);
        if(selectElem.value === 'Other') {
            targetInput.style.display = 'block';
            targetInput.classList.add('pop-in');
        } else {
            targetInput.style.display = 'none';
        }
    },

    addAnotherFamilyMember: function() {
        this.extraFamilyCount++;
        const container = document.getElementById('extraFamilyMembers');
        const blockId = 'extraFamBlock_' + this.extraFamilyCount;
        const otherRelId = 'otherRel_' + this.extraFamilyCount;
        
        const html = `
            <div class="extra-fam-block pop-in" id="${blockId}">
                <button class="del-btn hover-scale" style="position:absolute; top: 10px; right: 10px; z-index:10; padding: 5px 8px;" onclick="appAuth.removeFamilyBlock('${blockId}')"><i class="fa-solid fa-times"></i></button>
                <input type="text" class="input-field glow-focus fam-name" placeholder="Additional Family Name *">
                <input type="tel" class="input-field glow-focus fam-phone" placeholder="Mobile Number *">
                
                <select class="input-field glow-focus fam-relation" onchange="appAuth.toggleOtherRelation(this, '${otherRelId}')">
                    <option value="">Relation with Care Focus *</option>
                    <option value="Son">Son</option>
                    <option value="Daughter">Daughter</option>
                    <option value="Spouse">Spouse</option>
                    <option value="Father">Father</option>
                    <option value="Mother">Mother</option>
                    <option value="Other">Other</option>
                </select>
                <input type="text" id="${otherRelId}" class="input-field glow-focus fam-relation-other" placeholder="Specify Relation *" style="display: none; margin-top: -5px; margin-bottom: 15px;">
                
                <input type="email" class="input-field glow-focus fam-email" placeholder="Email (Optional)">
            </div>
        `;
        container.insertAdjacentHTML('beforeend', html);
    },
    removeFamilyBlock: function(blockId) {
        const block = document.getElementById(blockId);
        if (block) block.remove();
    },

    // creds: {phone, password, role} from fingerprint login; otherwise the form is used.
    // Returns false (fingerprint login only) when the saved details no longer match.
    login: async function(creds) {
        if (creds) this.currentSelectedRole = creds.role;
        const phone = creds ? creds.phone : document.getElementById('loginPhone').value.trim();
        const pass = creds ? creds.password : document.getElementById('loginPass').value;

        if (!phone || !pass) {
            alert("Please enter credentials.");
            return;
        }

        const loginBtn = document.querySelector('#formLogin button[onclick="appAuth.login()"]');
        const loginText = loginBtn ? loginBtn.innerHTML : '';
        if (loginBtn) { loginBtn.disabled = true; loginBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Logging in…'; }
        tempoApi.onWaiting = (on) => { if (loginBtn && on) loginBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Starting server… (up to 1 min)'; };
        try {
            const user = await tempoApi.login(phone, pass, this.currentSelectedRole);
            aiChat.resetSession();
            this.currentUserPhone = user.phone;
            this.currentSelectedRole = user.role;
            document.getElementById('loginPass').value = '';
            document.getElementById('authOverlay').classList.remove('active');
            document.getElementById('currentUserDisplay').innerText = user.name;
            if (typeof bioLogin !== 'undefined') bioLogin.afterLogin({ phone, password: pass, role: user.role }, user.name);
            document.getElementById('navAdminDashboard').style.display = user.role === 'Admin' ? 'flex' : 'none';

            await refreshAppState();
            const profiles = await appDatabase.getProfiles();

            if (profiles.length === 0 && user.role !== 'Admin') {
                appNav.startOnboarding();
            } else {
                appNav.goToHome();
            }
        } catch (error) {
            if (creds && /do not match/i.test(error.message || '')) return false;
            alert(error.message);
        } finally {
            tempoApi.onWaiting = null;
            if (loginBtn) { loginBtn.disabled = false; loginBtn.innerHTML = loginText; }
        }
    },
    logout: function() {
        if (typeof bioLogin !== 'undefined') { bioLogin.session = null; bioLogin.render(); }
        aiChat.resetSession();
        tempoApi.logout();
        if(sidebarMenu.classList.contains('open')) toggleSidebar();
        deviceLink.disconnectAll();
        if (typeof linkUI !== 'undefined') linkUI._auto = false;
        resetLiveTiles();

        this.currentUserPhone = null;
        appState.activeProfileId = null;
        appState.allowedProfileIds = [];
        activityTimeline.reset();

        document.getElementById('currentUserDisplay').innerText = "Live";
        document.getElementById('topNav').style.display = 'none';
        document.getElementById('bottomNav').style.display = 'none';

        document.getElementById('authOverlay').classList.add('active');
        this.showWelcomeScreen();

        document.getElementById('loginPhone').value = '';
        document.getElementById('loginPass').value = '';

        appNav.hideAllSections();
        document.getElementById('viewDashboard').style.display = 'block';
        document.querySelector('.nav-item[data-target="viewDashboard"]').classList.add('active');
    },
    
    deleteAccount: async function() {
        if (!this.currentUserPhone || this.currentSelectedRole === 'Admin') return;

        if (confirm("⚠️ WARNING: Permanently delete your account and ALL associated information (Profiles, Health Data, Logs, Alerts) from the database?")) {
            await appDatabase.deleteUserAndData(this.currentUserPhone, this.currentSelectedRole);
            alert("Account and all associated information successfully deleted from the database.");
            this.logout();
        }
    },
    
    signup: async function() {
        if (this.currentSelectedRole === 'Admin') {
            alert("Admin creation is restricted to developers only.");
            return;
        }

        const familyPassword = document.getElementById('signupPass').value; // Grab shared family password

        let primaryRelSelect = document.getElementById('signupRelation').value;
        let primaryRelation = primaryRelSelect === 'Other' ? document.getElementById('signupRelationOther').value.trim() : primaryRelSelect;

        const primaryMember = {
            name: document.getElementById('signupName').value.trim(),
            phone: document.getElementById('signupPhone').value.trim(),
            pass: familyPassword,
            relation: primaryRelation,
            email: document.getElementById('signupEmail').value.trim()
        };

        if(!primaryMember.name || !primaryMember.phone || !primaryMember.pass || !primaryMember.relation) { 
            alert("Please fill in all required (*) fields for the primary Care Family member."); 
            return; 
        }

        let familyDataToSave = [primaryMember];

        const extraBlocks = document.querySelectorAll('.extra-fam-block');
        for (let block of extraBlocks) {
            const name = block.querySelector('.fam-name').value.trim();
            const phone = block.querySelector('.fam-phone').value.trim();
            
            let dynRelSelect = block.querySelector('.fam-relation').value;
            let dynRelation = dynRelSelect === 'Other' ? block.querySelector('.fam-relation-other').value.trim() : dynRelSelect;
            const email = block.querySelector('.fam-email').value.trim();

            if(name && phone && dynRelation) {
                // Use the shared family password for extra members
                familyDataToSave.push({name, phone, pass: familyPassword, relation: dynRelation, email});
            }
        }

        for (let member of familyDataToSave) {
            const { error } = await appDatabase.saveUser({
                name: member.name,
                phone: member.phone,
                role: this.currentSelectedRole,
                password: member.pass
            });
            if (error) {
                alert('Registration could not be completed: ' + error.message);
                return;
            }
        }

        try {
            await tempoApi.login(primaryMember.phone, familyPassword, 'Care Family');
            aiChat.resetSession();
        } catch (error) {
            alert('Your account was saved, but login could not finish: ' + error.message);
            return;
        }
        alert(`Care Family accounts successfully recorded to Database! Proceeding to setup the Care Focus (Patient).`);
        
        this.currentUserPhone = primaryMember.phone;
        document.getElementById('authOverlay').classList.remove('active');
        document.getElementById('currentUserDisplay').innerText = primaryMember.name;
        document.getElementById('navAdminDashboard').style.display = "none"; 

        onboardingWizard.tempFamily = familyDataToSave.map(m => ({
            name: m.name,
            phone: m.phone,
            relation: m.relation,
            email: m.email
        }));

        appNav.startOnboarding();
    }
};

document.getElementById('tabSignup').onclick = (e) => {
    e.target.classList.add('active');
    document.getElementById('tabLogin').classList.remove('active');
    document.getElementById('formSignup').style.display = 'block';
    document.getElementById('formLogin').style.display = 'none';
};
document.getElementById('tabLogin').onclick = (e) => {
    e.target.classList.add('active');
    document.getElementById('tabSignup').classList.remove('active');
    document.getElementById('formLogin').style.display = 'block';
    document.getElementById('formSignup').style.display = 'none';
};

// --- View Navigation (Bottom Nav) ---
const navItems = document.querySelectorAll('.nav-item');
const viewSections = document.querySelectorAll('.view-section');

navItems.forEach(item => {
    item.addEventListener('click', () => {
        const targetView = item.getAttribute('data-target');
        if (targetView === 'viewInsights') aiChat.open();
        navItems.forEach(nav => nav.classList.remove('active'));
        item.classList.add('active');
        viewSections.forEach(section => {
            section.style.display = section.id === targetView ? 'block' : 'none';
            if (section.id === targetView) {
                // Re-trigger animation
                const animatedElements = section.querySelectorAll('.fade-in-up, .pop-in');
                animatedElements.forEach(el => {
                    el.style.animation = 'none';
                    void el.offsetWidth;
                    el.style.animation = null;
                });
            }
        });
        if(targetView === 'viewProfile') loadProfiles();
        if(targetView === 'viewTimeline') activityTimeline.refresh();
    });
});

// --- Hardware Tab Logic & Connectivity (see device-link.js) ---
// Two buttons: Wi-Fi and Bluetooth.
// Wi-Fi: reaches the device (over its Wi-Fi with the device code, or Bluetooth when it is offline),
// lists the networks the device can see and moves it to the one you tap. Networks the device has
// joined before connect without a password; new secured ones ask for it once.
const connStatus = document.getElementById('connStatus');
const connDetail = document.getElementById('connDetail');
const btnDisconnect = document.getElementById('btnDisconnect');
const btnWifi = document.getElementById('btnWifi');
const btnBle = document.getElementById('btnBle');
const wifiPanel = document.getElementById('wifiPanel');
const wifiList = document.getElementById('wifiList');
const pairCodeInput = document.getElementById('pairCode');

// Accepts the code as typed from the device screen: any case, spaces, with or without the dash.
function normCode(v) {
    const c = String(v || '').toUpperCase().replace(/[\s_]+/g, '');
    const m = /^(TC[0-9A-F]{12})(?:-?([0-9A-Z]{6,32}))?$/.exec(c);
    return m ? (m[2] ? m[1] + '-' + m[2] : m[1]) : c;
}
function linkEscape(t) { return String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function connMsg(text, kind) {
    const el = document.getElementById('connMsg');
    el.textContent = text || '';
    el.className = 'conn-msg' + (kind ? ' is-' + kind : '');
}
function deviceReachable() {
    const st = deviceLink.state;
    return st.ble === 'on' || st.local === 'on' || (st.remote === 'on' && st.deviceOnline === true);
}
function waitFor(test, ms) {
    return new Promise(resolve => {
        if (test()) return resolve(true);
        const t0 = Date.now();
        const iv = setInterval(() => {
            if (test()) { clearInterval(iv); resolve(true); }
            else if (Date.now() - t0 > ms) { clearInterval(iv); resolve(false); }
        }, 200);
    });
}

const linkUI = {
    aps: [], joining: null, pending: null,
    fillSettingsForm() {
        const st = deviceLink.settings;
        pairCodeInput.value = st.code || '';
        const f = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
        f('setPairCode', st.code); f('setBroker', st.broker); f('setBrokerUser', st.user); f('setBrokerPass', st.pass);
    },
    saveSettings() {
        const code = normCode(document.getElementById('setPairCode').value);
        if (code && !deviceLink.parseCode(code)) return alert('Invalid device code.');
        const broker = document.getElementById('setBroker').value.trim() || 'wss://broker.emqx.io:8084/mqtt';
        if (!/^wss?:\/\//.test(broker)) return alert('The server must start with wss://');
        deviceLink.updateSettings({ code, broker,
            user: document.getElementById('setBrokerUser').value.trim(),
            pass: document.getElementById('setBrokerPass').value });
        this.fillSettingsForm();
        if (code) deviceLink.connectRemote();
        alert('Saved.');
    },
    // After login: reconnect to the paired device automatically
    autoConnect() {
        this.fillSettingsForm();
        const st = deviceLink.settings;
        if (st.code && st.autoRemote) deviceLink.connectRemote();
    },
    render(state) {
        const on = deviceLink.anyConnected();
        const busy = ['remote', 'ble', 'local'].some(k => state[k] === 'connecting');
        const wifiOn = state.local === 'on' || (state.remote === 'on' && state.deviceOnline === true);
        const icon = document.getElementById('connIcon');
        let text = 'Disconnected', cls = 'red';
        if (state.ble === 'on' || wifiOn) { text = 'Connected'; cls = 'green'; }
        else if (state.remote === 'on' && state.deviceOnline === false) { text = 'Device offline'; cls = 'orange'; }
        else if (state.remote === 'on') { text = 'Waiting for device…'; cls = 'orange'; }
        else if (busy) { text = 'Connecting…'; cls = 'orange'; }
        connStatus.innerText = text;
        connStatus.className = 'text-' + cls;
        icon.className = 'icon-circle glow-' + cls;
        icon.innerHTML = state.ble === 'on' && !wifiOn ? '<i class="fa-brands fa-bluetooth-b"></i>' : '<i class="fa-solid fa-wifi"></i>';
        document.getElementById('dotWifi').className = 'conn-dot' + (wifiOn ? ' on' : state.remote === 'connecting' ? ' busy' : '');
        document.getElementById('dotBle').className = 'conn-dot' + (state.ble === 'on' ? ' on' : state.ble === 'connecting' ? ' busy' : '');
        btnDisconnect.disabled = !(on || busy);
        const badge = document.getElementById('hwLinkBadge');
        if (badge) { badge.innerText = text; badge.className = cls === 'green' ? 'badge-green pulse' : 'badge-orange'; }
        if (!on && !busy) { resetLiveTiles(); connDetail.innerText = ''; }
    },
    renderStatus(st) {
        this.status = st;
        connDetail.innerText = st.ssid ? (st.wifi ? st.ssid : st.ssid + ' · joining') : '';
        if (this.joining && st.ssid === this.joining && st.wifi) {
            connMsg('Connected to ' + this.joining, 'ok');
            this.joining = null; clearTimeout(this.joinTimer);
        }
        if (!wifiPanel.hidden) this.renderList();
    },

    // My devices: every device with its Online / Offline state, like a CCTV app.
    renderDevices(list) {
        const el = document.getElementById('devList');
        if (!el) return;
        const st = deviceLink.state;
        const cur = deviceLink.parseCode(deviceLink.settings.code);
        const linked = st.local === 'on' || (st.remote === 'on' && st.deviceOnline === true);
        const add = '<li><button class="dev-add" type="button" id="btnDevAdd">Add a device by ID</button></li>';
        if (!list.length) {
            el.innerHTML = '<li class="wifi-empty"><i class="fa-solid fa-spinner fa-spin"></i> Looking for devices…</li>' + add;
            return;
        }
        el.innerHTML = list.map(d => {
            const isCur = cur && cur.id === d.id;
            const on = d.online === true, off = d.online === false;
            const sub = on ? 'Online' + (d.ssid ? ' · ' + linkEscape(d.ssid) : '') : off ? 'Offline' : 'Checking…';
            let btn;
            if (isCur && linked) btn = '<button class="dev-btn is-on" type="button" disabled>Connected</button>';
            else if (isCur && st.remote === 'connecting') btn = '<button class="dev-btn" type="button" disabled>Connecting…</button>';
            else btn = `<button class="dev-btn" type="button" data-id="${d.id}"${off ? ' disabled' : ''}>Connect</button>`;
            return `<li class="dev-item">
                <span class="dev-dot${on ? ' on' : off ? ' off' : ''}"></span>
                <span class="dev-text"><span class="dev-name">TEMPO Care</span><span class="dev-sub${on ? ' on' : ''}">${d.id} · ${sub}</span></span>
                ${btn}
            </li>`;
        }).join('') + add;
    },
    async connectDevice(id) {
        connMsg('Connecting…');
        deviceLink.connectDevice(id);
        this.renderDevices(deviceLink.devices());
        if (await waitFor(deviceReachable, 15000)) { connMsg(''); return; }
        if (deviceLink.state.remote === 'on')
            connMsg('The device did not answer. Check that it is switched on and has Wi-Fi.', 'error');
        else connMsg('No internet connection. Check this phone\'s internet.', 'error');
    },

    async openWifi() {
        const open = wifiPanel.hidden;
        wifiPanel.hidden = !open;
        btnWifi.setAttribute('aria-expanded', String(open));
        btnWifi.classList.toggle('active', open);
        if (open) await this.scan();
    },
    // Wi-Fi and Bluetooth are separate: Wi-Fi reaches the device only over the internet / Wi-Fi,
    // using the device code. (If Bluetooth is already connected the list can use it too.)
    async reach() {
        if (deviceReachable()) return true;
        const st = deviceLink.settings;
        const codeRow = document.getElementById('codeRow');
        if (!st.code) {
            connMsg('Tap Connect next to your device in My devices.');
            return false;
        }
        connMsg('Connecting…');
        deviceLink.updateSettings({ autoRemote: true });
        if (deviceLink.state.remote !== 'on') deviceLink.connectRemote();
        if (await waitFor(deviceReachable, 10000)) { connMsg(''); return true; }
        if (deviceLink.state.remote === 'on')
            connMsg('The device is not online. Check that it is switched on and connected to your home Wi-Fi (set its Wi-Fi once with Bluetooth, next to the device).', 'error');
        else connMsg('No internet connection to the TEMPO Care relay. Check this phone\'s internet.', 'error');
        return false;
    },
    async scan() {
        wifiList.innerHTML = '<li class="wifi-empty"><i class="fa-solid fa-spinner fa-spin"></i> Searching…</li>';
        if (!await this.reach()) { wifiList.innerHTML = ''; return; }
        const got = new Promise(resolve => { this.pending = resolve; setTimeout(() => resolve(null), 12000); });
        try { await deviceLink.scanWifi(); } catch (e) { this.pending = null; wifiList.innerHTML = ''; return connMsg(e.message, 'error'); }
        const aps = await got;
        this.pending = null;
        if (aps === null) { wifiList.innerHTML = ''; return connMsg('No answer from the device.', 'error'); }
        this.aps = aps;
        this.renderList();
    },
    onScan(aps) { if (this.pending) this.pending(aps); },
    renderList() {
        const cur = this.status && this.status.wifi ? this.status.ssid : '';
        if (!this.aps.length) { wifiList.innerHTML = '<li class="wifi-empty">No networks found</li>'; return; }
        const bars = r => r >= -55 ? 4 : r >= -67 ? 3 : r >= -78 ? 2 : 1;
        const sorted = this.aps.slice().sort((a, b) => (b.s === cur) - (a.s === cur) || (!!b.k - !!a.k) || b.r - a.r);
        wifiList.innerHTML = sorted.map(a => {
            const tag = a.s === cur ? '<span class="wifi-tag on">Connected</span>'
                      : a.s === this.joining ? '<span class="wifi-tag">Joining…</span>'
                      : a.k ? '<span class="wifi-tag">Saved</span>' : '';
            return `<li class="wifi-item${a.s === cur ? ' current' : ''}" data-ssid="${linkEscape(a.s)}" data-open="${a.o ? 1 : 0}" data-known="${a.k ? 1 : 0}">
                <button class="wifi-row" type="button">
                    <span class="wifi-bars b${bars(a.r)}" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
                    <span class="wifi-name">${linkEscape(a.s)}</span>${tag}
                    ${a.o ? '' : '<i class="fa-solid fa-lock wifi-lock" aria-label="secured"></i>'}
                </button>
            </li>`;
        }).join('');
    },
    pick(li) {
        const ssid = li.dataset.ssid;
        const cur = this.status && this.status.wifi ? this.status.ssid : '';
        if (ssid === cur) return;
        wifiList.querySelectorAll('.wifi-pass').forEach(el => el.remove());
        if (li.dataset.known === '1' || li.dataset.open === '1') return this.join(ssid, '');
        const form = document.createElement('form');
        form.className = 'wifi-pass';
        form.innerHTML = '<input type="password" class="input-field" placeholder="Password" autocomplete="current-password" minlength="8" required>' +
                         '<button class="action-btn gradient-blue" type="submit">Join</button>';
        form.addEventListener('submit', (e) => {
            e.preventDefault();
            const pass = form.querySelector('input').value;
            if (pass.length < 8) return connMsg('At least 8 characters.', 'error');
            form.remove();
            this.join(ssid, pass);
        });
        li.append(form);
        form.querySelector('input').focus();
    },
    async join(ssid, pass) {
        try {
            await deviceLink.setWifi(ssid, pass);
        } catch (e) { return connMsg(e.message, 'error'); }
        this.joining = ssid;
        connMsg('Joining ' + ssid + '…');
        this.renderList();
        clearTimeout(this.joinTimer);
        this.joinTimer = setTimeout(() => {
            if (this.joining !== ssid) return;
            this.joining = null; this.renderList();
            connMsg('Could not join ' + ssid + '. Check the password.', 'error');
        }, 40000);
    }
};

function resetLiveTiles() {
    document.getElementById('valActivity').innerText = "Waiting...";
    document.getElementById('valActivity').className = "text-muted";
    document.getElementById('mainPredIcon').className = "fa-solid fa-spinner fa-spin text-muted";
    document.getElementById('mainPredIcon').parentElement.className = "pred-icon-large";
    document.querySelectorAll('.act-box').forEach(b => b.classList.remove('active'));
    document.getElementById('valAudio').innerText = "Waiting...";
    document.getElementById('valAudio').className = "text-muted";
    document.getElementById('mainAudioIcon').className = "fa-solid fa-spinner fa-spin text-muted";
    document.getElementById('mainAudioIcon').parentElement.className = "pred-icon-large";
    document.querySelectorAll('.aud-box').forEach(b => b.classList.remove('active'));
    if (typeof sensorPlots !== 'undefined') sensorPlots.disconnected();   // gap in the live sensor charts
}
// kept for older call sites
function setDisconnected() { resetLiveTiles(); }

deviceLink.on('state', (st) => linkUI.render(st));
deviceLink.on('live', (msg, raw) => updateUI(raw || msg));   // raw text: the sensor card shows the packet
deviceLink.on('status', (st) => linkUI.renderStatus(st));
deviceLink.on('paired', () => { linkUI.fillSettingsForm(); });
deviceLink.on('need-pairing', () => connMsg('Tap Connect next to your device in My devices.'));
deviceLink.on('decrypt-error', () => {
    if (!deviceReachable()) connMsg('This device runs old firmware. Flash the new firmware once, then it connects without a code.', 'error');
});
deviceLink.on('devices', (list) => linkUI.renderDevices(list));
deviceLink.on('state', () => linkUI.renderDevices(deviceLink.devices()));
document.getElementById('devList').addEventListener('click', (e) => {
    const b = e.target.closest('.dev-btn[data-id]');
    if (b) return linkUI.connectDevice(b.dataset.id);
    if (e.target.closest('#btnDevAdd')) {
        const row = document.getElementById('codeRow');
        row.hidden = !row.hidden;
        if (!row.hidden) pairCodeInput.focus();
    }
});
deviceLink.on('scan', (aps) => linkUI.onScan(aps));
deviceLink.on('ack', (m) => {
    if (m.cmd === 'pair' && !m.ok) return connMsg('Pairing closed. Restart the device to pair again.', 'error');
    if (m.cmd === 'wifi' && !m.ok) { linkUI.joining = null; linkUI.renderList(); connMsg(m.msg || 'Could not change network.', 'error'); }
});

btnWifi.addEventListener('click', () => linkUI.openWifi());
document.getElementById('btnRescan').addEventListener('click', () => linkUI.scan());
wifiList.addEventListener('click', (e) => {
    const row = e.target.closest('.wifi-row');
    if (row) linkUI.pick(row.closest('.wifi-item'));
});
document.getElementById('btnCodeConnect').addEventListener('click', () => {
    const code = normCode(pairCodeInput.value);
    if (!deviceLink.parseCode(code)) return connMsg('Enter the device ID, e.g. TC30EDA0E25332.', 'error');
    document.getElementById('codeRow').hidden = true;
    linkUI.connectDevice(code);
});

function bleErrorText(err) {
    const m = String((err && err.message) || '');
    if (!deviceLink.bleSupported()) return 'Bluetooth needs Chrome or Edge.';
    if (err && err.name === 'NotFoundError' && /cancel/i.test(m)) return 'No device chosen.';
    if (err && err.name === 'NotFoundError') return 'Turn on Bluetooth.';
    if (err && err.name === 'SecurityError') return 'Bluetooth blocked by the browser.';
    if (err && err.name === 'NetworkError') return 'Connection dropped. Move closer.';
    return m || 'Bluetooth failed.';
}

btnBle.addEventListener('click', async () => {
    if (deviceLink.state.ble === 'on') return;
    if (!deviceLink.bleSupported()) return connMsg(bleErrorText(), 'error');
    btnBle.disabled = true;
    connMsg('Choose your device…');
    try {
        await deviceLink.connectBLE();
        connMsg('');
        if (!wifiPanel.hidden) linkUI.scan();
    } catch (err) {
        console.error('BLE Error:', err);
        connMsg(bleErrorText(err), 'error');
    } finally {
        btnBle.disabled = false;
    }
});

btnDisconnect.addEventListener('click', () => {
    deviceLink.updateSettings({ autoRemote: false });
    deviceLink.disconnectAll();
    wifiPanel.hidden = true; btnWifi.classList.remove('active');
    connMsg('');
    resetLiveTiles();
});

linkUI.fillSettingsForm();
deviceLink.startFinder();

// The local LLM assistant is implemented in chat.js.

// --- UI Helper Functions ---
function getIconClass(act) {
    const map = {
        "Standing": "fa-person", "Sitting": "fa-chair", "Stand_To_Sit": "fa-arrow-down", 
        "Sit_To_Stand": "fa-arrow-up", "Walking": "fa-person-walking", "Entry": "fa-door-open", 
        "Exit": "fa-door-closed", "No_Person": "fa-user-slash"
    };
    return map[act] || "fa-spinner fa-spin";
}

function getAudioIconClass(aud) {
    const map = {
        walkercrutch: "fa-person-walking-with-cane", walker: "fa-person-walking-with-cane",
        bathroomtap: "fa-faucet-drip", basintap: "fa-sink",
        flush: "fa-toilet", flash: "fa-toilet",
        shower: "fa-shower", door: "fa-door-closed",
        noclass: "fa-microphone-slash"
    };
    return map[String(aud || '').toLowerCase().replace(/[\s_\-]/g, '')] || "fa-spinner fa-spin";
}

// The activity timeline (queue, retry and per-person history) is implemented in timeline.js.

async function loadProfiles() {
    const profiles = await appDatabase.getProfiles();
    const list = document.getElementById('profileList');
    if(profiles.length === 0) { list.innerHTML = "<p class='text-muted' style='text-align:center;'>No profiles found. Add one with the Add button above.</p>"; return; }
    list.innerHTML = profiles.map(p => 
        `<div class="stat-item glass-sub-panel pop-in hover-scale-subtle" style="border-left: 4px solid var(--accent-cyan);">
            <div class="icon-circle glow-cyan" style="width: 50px; height: 50px; font-size: 1.4rem; overflow: hidden; padding: 0;">
                ${p.photo_data ? `<img src="${p.photo_data}" style="width: 100%; height: 100%; object-fit: cover;">` : `<i class="fa-solid fa-user"></i>`}
            </div>
            <div style="flex: 1; margin-left: 15px;">
                <strong class="text-main" style="font-size: 1.1rem;">${p.name}</strong> <span class="text-muted">(Age: ${p.age} / ${p.gender})</span><br>
                <small class="text-cyan">Family Members Attached: <span style="font-weight: 700;">${p.family_members ? p.family_members.length : 0}</span></small>
            </div>
            <button class="del-btn hover-scale" onclick="appNav.deleteProfile(${p.id})"><i class="fa-solid fa-trash"></i></button>
        </div>`
    ).join('');
}

// --- AI Backtracking Logic (Mirrored from Firmware) ---
const activityTracker = {
    HISTORY_SIZE: 150,
    historyBuffer: [],
    lastTrackedState: "No_Person",
    backtrackTimer: null,

    logActivity: function(activity) {
        if (this.historyBuffer.length >= this.HISTORY_SIZE) this.historyBuffer.shift(); 
        
        this.historyBuffer.push({
            timestamp: Date.now(),
            originalActivity: activity,
            correctedActivity: activity,
            isCorrected: false
        });
        this.checkBacktracking(activity);
    },

    applyBacktracking: function(triggeringEvent, correctPastState, stopCond1, stopCond2) {
        let correctedCount = 0;
        for (let i = this.historyBuffer.length - 1; i >= 0; i--) {
            let entry = this.historyBuffer[i];
            if (entry.correctedActivity === stopCond1 || entry.correctedActivity === stopCond2) break;
            
            if (entry.correctedActivity !== correctPastState && entry.correctedActivity !== triggeringEvent && entry.correctedActivity !== "Loading Buffer...") {
                entry.correctedActivity = correctPastState;
                entry.isCorrected = true;
                correctedCount++;
            }
        }
        return correctedCount;
    },

    checkBacktracking: function(currentState) {
        if (currentState === this.lastTrackedState) return;

        let correctedFrames = 0;
        let correctionMsg = "";

        if (currentState === "Sit_To_Stand") {
            correctedFrames = this.applyBacktracking("Sit_To_Stand", "Sitting", "Stand_To_Sit", "Walking");
            correctionMsg = "Prior states corrected to 'Sitting' due to Sit-to-Stand trigger.";
        } 
        else if (currentState === "Stand_To_Sit") {
            correctedFrames = this.applyBacktracking("Stand_To_Sit", "Standing", "Sit_To_Stand", "Walking");
            correctionMsg = "Prior states corrected to 'Standing' due to Stand-to-Sit trigger.";
        }
        else if (currentState === "Sitting" && this.lastTrackedState === "Standing") {
            correctedFrames = this.applyBacktracking("Auto_Correct_to_Sit", "Sitting", "Stand_To_Sit", "Walking");
            correctionMsg = "Auto-corrected 'Standing' gap directly to 'Sitting'.";
        }
        else if (currentState === "Standing" && this.lastTrackedState === "Sitting") {
            correctedFrames = this.applyBacktracking("Auto_Correct_to_Stand", "Standing", "Sit_To_Stand", "Walking");
            correctionMsg = "Auto-corrected 'Sitting' gap directly to 'Standing'.";
        }

        this.lastTrackedState = currentState;

        if (correctedFrames > 0) {
            this.showBacktrackUI(correctionMsg, correctedFrames);
        }
    },

    showBacktrackUI: function(msg, frames) {
        const card = document.getElementById('uiBacktrackCard');
        const msgEl = document.getElementById('backtrackMsg');
        const detailsEl = document.getElementById('backtrackDetails');

        msgEl.innerText = msg;
        detailsEl.innerText = `${frames} historical frames retroactively updated.`;

        card.style.display = 'block';
        card.classList.remove('flash');
        void card.offsetWidth;
        card.classList.add('flash');

        clearTimeout(this.backtrackTimer);
        this.backtrackTimer = setTimeout(() => { card.style.display = 'none'; }, 6000);
    }
};

// --- Updated UI Handler ---
function normLabel(x) { return String(x || '').toLowerCase().replace(/[\s_\-]/g, ''); }

function updateUI(dataStr) {
    try {
        const data = typeof dataStr === 'string' ? JSON.parse(dataStr) : dataStr;
        sensorPlots.receive(data, typeof dataStr === 'string' ? dataStr : JSON.stringify(data));  // distance / velocity / angle / position, whatever the packet carries
        if (data.activity) {
            const elActivity = document.getElementById('valActivity');
            const mainPredIcon = document.getElementById('mainPredIcon');
            const mainPredIconWrap = mainPredIcon.parentElement;
            const activityBoxes = document.querySelectorAll('.act-box');

            elActivity.innerText = data.activity.replace(/_/g, ' ');
            elActivity.className = "pred-text text-gradient-blue-purple";
            mainPredIcon.className = "fa-solid " + getIconClass(data.activity);
            
            // Add pulse glow based on activity change
            mainPredIconWrap.className = "pred-icon-large pulse-glow-purple";

            activityBoxes.forEach(box => {
                if (box.dataset.act === data.activity) box.classList.add('active');
                else box.classList.remove('active');
            });

            activityTracker.logActivity(data.activity);

            // Repeated frames are deduplicated per person; "Loading Buffer..." is not an activity label.
            activityTimeline.receive(data.activity);
        }

        // --- 2. Parse Audio Classification ---
        if (data.audio) {
            const elAudio = document.getElementById('valAudio');
            const mainAudioIcon = document.getElementById('mainAudioIcon');
            const mainAudioIconWrap = mainAudioIcon.parentElement;
            const audioBoxes = document.querySelectorAll('.aud-box');

            // Format title by removing underscores for display (e.g., 'bathroom_tap' -> 'bathroom tap')
            let displayAudioName = data.audio.replace(/_/g, ' ');
            if (data.audio.toLowerCase() === 'flash') displayAudioName = "Flush"; // Automatically correct visual typo on the dashboard
            if (normLabel(data.audio) === 'walkercrutch') displayAudioName = "Walker / Crutch";
            if (normLabel(data.audio) === 'noclass') displayAudioName = "No Class";
            if (typeof data.aconf === 'number') displayAudioName += ` · ${Math.round(data.aconf * 100)}%`;

            elAudio.innerText = displayAudioName;
            elAudio.className = "pred-text text-gradient-cyan-blue";
            mainAudioIcon.className = "fa-solid " + getAudioIconClass(data.audio);
            
            // Re-apply glowing pulse
            mainAudioIconWrap.className = "pred-icon-large pulse-glow-cyan";

            audioBoxes.forEach(box => {
                // Allows matching whether the ESP32 sends it with spaces or underscores
                const standardizedDataAud = normLabel(box.dataset.aud);
                let standardizedIncomingAud = normLabel(data.audio);
                if (standardizedIncomingAud === 'flash') standardizedIncomingAud = 'flush';
                
                if (standardizedDataAud === standardizedIncomingAud) {
                    box.classList.add('active');
                } else {
                    box.classList.remove('active');
                }
            });
        }
    } catch (e) {
        console.warn("Error parsing UI update:", e);
    }
}


// --- Appearance: dark / light mode (saved on this device) ---
const appTheme = {
    get() { return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'; },
    set(theme) {
        if (theme === 'light') document.documentElement.dataset.theme = 'light';
        else delete document.documentElement.dataset.theme;
        try { localStorage.setItem('tempo.theme', theme); } catch (e) {}
        const meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.content = theme === 'light' ? '#f4f7fb' : '#0b1024';
        this.sync();
        if (typeof sensorPlots !== 'undefined' && sensorPlots.applyTheme) sensorPlots.applyTheme();
    },
    sync() {
        document.querySelectorAll('[data-theme-choice]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.themeChoice === this.get())));
    }
};
document.querySelectorAll('[data-theme-choice]').forEach(b => b.addEventListener('click', () => appTheme.set(b.dataset.themeChoice)));
appTheme.set(appTheme.get());
