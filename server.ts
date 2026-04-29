import express from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import { fileURLToPath } from 'url';
import session from 'express-session';
import cookieParser from 'cookie-parser';
import { Client, GatewayIntentBits, Events, PermissionsBitField, InteractionType, ModalSubmitInteraction, ButtonInteraction, EmbedBuilder, VoiceChannel } from 'discord.js';
import DiscordOAuth2 from 'discord-oauth2';
import admin from 'firebase-admin';
import { getFirestore, Firestore } from 'firebase-admin/firestore';
import fs from 'fs';
import dotenv from 'dotenv';
import { TicketSystem } from './src/tickets.js';
import { ApplicationSystem } from './src/applications.js';
import { TempVoiceSystem } from './src/tempvoice.js';
import { ModerationSystem } from './src/moderation.js';
import { RoleSystem } from './src/roles.js';
import { LoggingSystem } from './src/logging.js';
import { MusicSystem } from './src/music.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Initialize Firebase Admin
const firebaseConfigPath = path.join(__dirname, 'firebase-applet-config.json');
const serviceAccountPath = path.join(__dirname, 'service-account.json');
let db: Firestore;

if (fs.existsSync(firebaseConfigPath)) {
  const firebaseConfig = JSON.parse(fs.readFileSync(firebaseConfigPath, 'utf8'));
  if (admin.apps.length === 0) {
    if (fs.existsSync(serviceAccountPath)) {
      const serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        projectId: firebaseConfig.projectId,
      });
      console.log('Firebase initialized using local service-account.json');
    } else {
      admin.initializeApp({
        projectId: firebaseConfig.projectId,
      });
    }
  }
  db = getFirestore(firebaseConfig.firestoreDatabaseId);
} else {
  console.error('ERROR: firebase-applet-config.json not found.');
  console.error('If running locally, please ensure you have your Firebase configuration file.');
  process.exit(1);
}

// Discord Bot Setup
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildVoiceStates,
  ],
});

// Initialize Systems
let ticketSystem: TicketSystem;
let applicationSystem: ApplicationSystem;
let tempVoiceSystem: TempVoiceSystem;
let moderationSystem: ModerationSystem;
let roleSystem: RoleSystem;
let loggingSystem: LoggingSystem;
let musicSystem: MusicSystem;

const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const CLIENT_ID = process.env.DISCORD_CLIENT_ID;
const CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET;
const APP_URL = process.env.APP_URL || 'http://localhost:3000';
const REDIRECT_URI = `${APP_URL}/api/auth/callback`;

const oauth = new DiscordOAuth2();

// Helper function to format duration
function formatDuration(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;

  if (hours > 0) {
    return `${hours}:${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  } else {
    return `${minutes}:${secs.toString().padStart(2, '0')}`;
  }
}

client.once(Events.ClientReady, async (c) => {
  console.log(`Bot logged in as ${c.user.tag}`);
  
  // Initialize systems
  ticketSystem = new TicketSystem(client, db);
  applicationSystem = new ApplicationSystem(client, db);
  tempVoiceSystem = new TempVoiceSystem(client, db);
  moderationSystem = new ModerationSystem(client, db);
  roleSystem = new RoleSystem(client, db);
  loggingSystem = new LoggingSystem(client, db);
  musicSystem = new MusicSystem(client, db);
  
  // Set up event logging
  await loggingSystem.setupEventLogging();
  
  // Initialize temp voice for all guilds
  for (const guild of client.guilds.cache.values()) {
    await tempVoiceSystem.initializeGuild(guild.id);
  }

  // Check for expired punishments every 5 minutes
  setInterval(async () => {
    await moderationSystem.checkExpiredPunishments();
  }, 5 * 60 * 1000);
});

client.on(Events.GuildMemberAdd, async (member) => {
  const guildId = member.guild.id;
  try {
    // Apply auto-roles
    await roleSystem.applyAutoRoles(member);

    const guildDoc = await db.collection('guilds').doc(guildId).get();
    if (guildDoc.exists) {
      const data = guildDoc.data();
      const settings = data?.settings;

      if (settings?.welcomeEnabled && settings?.welcomeMessage) {
        let channel = null;
        
        if (settings.welcomeChannel) {
          channel = member.guild.channels.cache.get(settings.welcomeChannel);
        } else {
          channel = member.guild.systemChannel || member.guild.channels.cache.find(ch => ch.isTextBased());
        }

        if (channel && 'send' in channel) {
          let msg = settings.welcomeMessage.replace(/{user}/g, `<@${member.id}>`).replace(/{guild}/g, member.guild.name);
          await (channel as any).send(msg);
        }
      }
    }
  } catch (err) {
    console.error('Error in guild member add handler:', err);
  }
});

// Basic Moderation & Custom Commands Logic
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || !message.guild) return;

  const guildId = message.guild.id;
  const guildDoc = await db.collection('guilds').doc(guildId).get();
  const data = guildDoc.exists ? guildDoc.data() : {};
  const settings = data?.settings || {};
  const moderation = data?.moderation || { badWordFilter: false };
  const leveling = data?.leveling || { enabled: false, xpRate: 15, levelUpMessage: '{user} just advanced to **Level {level}**! \ud83c\udf89' };
  const prefix = settings?.prefix || '!';

  // Advanced Auto-Moderation
  const autoModDeleted = await moderationSystem.checkAutoMod(message);
  if (autoModDeleted) return;

  // Legacy Bad Word Filter (for backward compatibility)
  if (moderation.badWordFilter) {
    const badWords = ['fuck', 'shit', 'bitch']; // A basic list; extended lists can be used
    const hasBadWord = badWords.some(word => message.content.toLowerCase().includes(word));
    if (hasBadWord && !message.member?.permissions.has(PermissionsBitField.Flags.Administrator)) {
      await message.delete().catch(() => {});
      const warning = await message.channel.send(`<@${message.author.id}>, your message was deleted due to inappropriate language.`);
      setTimeout(() => warning.delete().catch(() => {}), 5000);
      return;
    }
  }

  // Leveling System
  if (leveling.enabled && !message.content.startsWith(prefix)) {
    const userLevelRef = db.collection('guilds').doc(guildId).collection('members').doc(message.author.id);
    const userLevelDoc = await userLevelRef.get();
    let currentXp = 0;
    let currentLevel = 0;
    if (userLevelDoc.exists) {
      const ud = userLevelDoc.data();
      currentXp = ud?.xp || 0;
      currentLevel = ud?.level || 0;
    }

    const newXp = currentXp + (leveling.xpRate || 15);
    const nextLevelXp = (currentLevel + 1) * 100; // simplistic formula
    let newLevel = currentLevel;
    let leveledUp = false;

    if (newXp >= nextLevelXp) {
      newLevel++;
      leveledUp = true;
    }

    await userLevelRef.set({ xp: newXp, level: newLevel }, { merge: true });

    if (leveledUp && leveling.levelUpMessage) {
      const msg = leveling.levelUpMessage.replace(/{user}/g, `<@${message.author.id}>`).replace(/{level}/g, newLevel.toString());
      await message.channel.send(msg);
    }
  }

  if (!message.content.startsWith(prefix)) return;

  const args = message.content.slice(prefix.length).trim().split(/ +/);
  const commandName = args.shift()?.toLowerCase();
  if (!commandName) return;
  const cleanCmdName = commandName;

  // Handle Moderation Commands
  if (cleanCmdName === 'warn') {
    if (!message.member?.permissions.has(PermissionsBitField.Flags.ManageMessages)) {
      return message.reply('You do not have permission to warn members.');
    }
    const member = message.mentions.members?.first();
    if (!member) return message.reply('Please mention a member to warn.');
    const reason = args.join(' ') || 'No reason provided';
    try {
      await moderationSystem.warnUser(guildId, message.member, member.user, reason);
      message.reply(`Warned ${member.user.tag} for: ${reason}`);
    } catch (err) {
      message.reply('Failed to warn member.');
    }
    return;
  }

  if (cleanCmdName === 'mute') {
    if (!message.member?.permissions.has(PermissionsBitField.Flags.ModerateMembers)) {
      return message.reply('You do not have permission to mute members.');
    }
    const member = message.mentions.members?.first();
    if (!member) return message.reply('Please mention a member to mute.');
    const duration = parseInt(args[1]) || 10; // Default 10 minutes
    const reason = args.slice(2).join(' ') || 'No reason provided';
    try {
      await moderationSystem.muteUser(guildId, message.member, member, reason, duration);
      message.reply(`Muted ${member.user.tag} for ${duration} minutes: ${reason}`);
    } catch (err) {
      message.reply('Failed to mute member. Make sure a muted role is configured.');
    }
    return;
  }

  if (cleanCmdName === 'kick') {
    if (!message.member?.permissions.has(PermissionsBitField.Flags.KickMembers)) {
      return message.reply('You do not have permission to kick members.');
    }
    const member = message.mentions.members?.first();
    if (!member) return message.reply('Please mention a member to kick.');
    const reason = args.slice(1).join(' ') || 'No reason provided';
    try {
      await moderationSystem.kickUser(guildId, message.member, member, reason);
      message.reply(`Kicked ${member.user.tag} for: ${reason}`);
    } catch (err) {
      message.reply('Failed to kick member.');
    }
    return;
  }

  if (cleanCmdName === 'ban') {
    if (!message.member?.permissions.has(PermissionsBitField.Flags.BanMembers)) {
      return message.reply('You do not have permission to ban members.');
    }
    const member = message.mentions.members?.first();
    if (!member) return message.reply('Please mention a member to ban.');
    const reason = args.slice(1).join(' ') || 'No reason provided';
    try {
      await moderationSystem.banUser(guildId, message.member, member.user, reason);
      message.reply(`Banned ${member.user.tag} for: ${reason}`);
    } catch (err) {
      message.reply('Failed to ban member.');
    }
    return;
  }

  if (cleanCmdName === 'warnings') {
    const member = message.mentions.members?.first() || message.member;
    try {
      const warnings = await moderationSystem.getUserWarnings(guildId, member.user.id);
      const cases = await moderationSystem.getUserCases(guildId, member.user.id);
      
      const embed = new EmbedBuilder()
        .setTitle(`Moderation History for ${member.user.tag}`)
        .addFields(
          { name: 'Active Warnings', value: warnings.length.toString(), inline: true },
          { name: 'Total Cases', value: cases.length.toString(), inline: true }
        )
        .setColor(0x0099ff);

      if (warnings.length > 0) {
        const warningList = warnings.slice(0, 10).map(w => `**${w.points}pt** - ${w.reason}`).join('\n');
        embed.addFields({ name: 'Recent Warnings', value: warningList, inline: false });
      }

      message.reply({ embeds: [embed] });
    } catch (err) {
      message.reply('Failed to fetch moderation history.');
    }
    return;
  }

  // Music Commands
  if (cleanCmdName === 'play') {
    const query = args.join(' ');
    if (!query) return message.reply('Please provide a song name or URL.');
    
    if (!message.member?.voice.channel) {
      return message.reply('You must be in a voice channel to play music.');
    }

    try {
      const voiceChannel = message.member.voice.channel as VoiceChannel;
      await musicSystem.joinVoiceChannel(message.member, voiceChannel);
      const song = await musicSystem.addSong(guildId, query, message.member);
      
      if (song) {
        const embed = new EmbedBuilder()
          .setTitle('Added to Queue')
          .setDescription(`**[${song.title}](${song.url})**`)
          .addFields(
            { name: 'Duration', value: formatDuration(song.duration), inline: true },
            { name: 'Requested by', value: `<@${song.requestedBy}>`, inline: true }
          )
          .setThumbnail(song.thumbnail || '')
          .setColor(0x0099ff);
        
        message.reply({ embeds: [embed] });
      } else {
        message.reply('Could not find that song.');
      }
    } catch (err) {
      message.reply('Error playing song.');
    }
    return;
  }

  if (cleanCmdName === 'skip') {
    try {
      const success = await musicSystem.skipSong(guildId, message.member!);
      if (success) {
        message.reply('Skipped song.');
      } else {
        message.reply('Cannot skip song. You might not have permission or no song is playing.');
      }
    } catch (err) {
      message.reply('Error skipping song.');
    }
    return;
  }

  if (cleanCmdName === 'pause') {
    try {
      const success = await musicSystem.pauseSong(guildId, message.member!);
      if (success) {
        message.reply('Paused music.');
      } else {
        message.reply('Cannot pause. You might not have permission or no song is playing.');
      }
    } catch (err) {
      message.reply('Error pausing music.');
    }
    return;
  }

  if (cleanCmdName === 'resume') {
    try {
      const success = await musicSystem.resumeSong(guildId, message.member!);
      if (success) {
        message.reply('Resumed music.');
      } else {
        message.reply('Cannot resume. You might not have permission or music is not paused.');
      }
    } catch (err) {
      message.reply('Error resuming music.');
    }
    return;
  }

  if (cleanCmdName === 'queue') {
    const queue = musicSystem.getQueue(guildId);
    if (queue) {
      const embed = musicSystem.createQueueEmbed(queue);
      message.reply({ embeds: [embed] });
    } else {
      message.reply('No music queue.');
    }
    return;
  }

  if (cleanCmdName === 'leave') {
    try {
      await musicSystem.leaveVoiceChannel(guildId);
      message.reply('Left voice channel.');
    } catch (err) {
      message.reply('Error leaving voice channel.');
    }
    return;
  }

  if (cleanCmdName === 'volume') {
    const volume = parseInt(args[0]);
    if (isNaN(volume) || volume < 0 || volume > 100) {
      return message.reply('Please provide a volume between 0 and 100.');
    }

    try {
      const success = await musicSystem.setVolume(guildId, volume, message.member!);
      if (success) {
        message.reply(`Volume set to ${volume}%`);
      } else {
        message.reply('Cannot set volume. You might not have permission.');
      }
    } catch (err) {
      message.reply('Error setting volume.');
    }
    return;
  }

  // Custom Commands from DB
  const cmdDoc = await db.collection('guilds').doc(guildId).collection('commands').doc(cleanCmdName).get();
  if (cmdDoc.exists) {
    const cmdData = cmdDoc.data();
    message.channel.send(cmdData?.response || 'Error retrieving response.');
  }
});

// Interaction Handlers
client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isButton() && !interaction.isModalSubmit()) return;

  try {
    // Ticket interactions
    if (interaction.customId.startsWith('ticket_create_')) {
      const [, , panelId, buttonId] = interaction.customId.split('_');
      await ticketSystem.createTicket(interaction, panelId, buttonId);
    } else if (interaction.customId.startsWith('ticket_claim_')) {
      const ticketId = interaction.customId.split('_')[2];
      await ticketSystem.claimTicket(interaction, ticketId);
    } else if (interaction.customId.startsWith('ticket_close_')) {
      const ticketId = interaction.customId.split('_')[2];
      await ticketSystem.closeTicket(interaction, ticketId);
    }
    
    // Application interactions
    else if (interaction.customId.startsWith('application_submit_')) {
      const formId = interaction.customId.split('_')[2];
      await applicationSystem.showApplicationModal(interaction, formId);
    } else if (interaction.customId.startsWith('application_modal_')) {
      const formId = interaction.customId.split('_')[2];
      const responses: Record<string, any> = {};
      
      for (const [key, value] of Object.entries((interaction as ModalSubmitInteraction).fields)) {
        if (key.startsWith('field_')) {
          const fieldId = key.replace('field_', '');
          responses[fieldId] = value;
        }
      }
      
      await applicationSystem.submitApplication(interaction, formId, responses);
    } else if (interaction.customId.startsWith('app_accept_')) {
      const applicationId = interaction.customId.split('_')[2];
      await applicationSystem.reviewApplication(interaction, applicationId, 'accepted');
    } else if (interaction.customId.startsWith('app_reject_')) {
      const applicationId = interaction.customId.split('_')[2];
      await applicationSystem.reviewApplication(interaction, applicationId, 'rejected');
    } else if (interaction.customId.startsWith('app_review_')) {
      const applicationId = interaction.customId.split('_')[2];
      await applicationSystem.reviewApplication(interaction, applicationId, 'under_review');
    }
    
    // Reaction role interactions
    else if (interaction.customId.startsWith('reaction_role_')) {
      const parts = interaction.customId.split('_');
      const panelId = parts[2];
      const roleId = parts[3];
      
      if (roleId === 'dropdown') {
        // Handle dropdown selection
        const selectedRoleIds = (interaction as any).values || [];
        await roleSystem.handleDropdownRole(interaction, panelId, selectedRoleIds);
      } else {
        // Handle button click
        await roleSystem.handleReactionRole(interaction, panelId, roleId);
      }
    }
  } catch (error) {
    console.error('Interaction error:', error);
    if (!interaction.replied) {
      await interaction.reply({ content: 'An error occurred while processing this interaction.', ephemeral: true });
    }
  }
});

// Voice State Change Handler for Temp Voice
client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
  if (!newState.member) return;

  // Check if user joined a temp voice creation channel
  if (newState.channel && !oldState.channel) {
    const config = await tempVoiceSystem.getTempVoiceConfig(newState.guild.id);
    if (config && config.enabled && newState.channel.id === config.channelId) {
      await tempVoiceSystem.createTempVoiceChannel(newState.member);
    }
  }
});

if (BOT_TOKEN) {
  client.login(BOT_TOKEN).catch(err => console.error('Discord login failed:', err));
} else {
  console.warn('DISCORD_BOT_TOKEN not provided. Bot features will be disabled.');
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());
  app.use(cookieParser());
  app.use(session({
    secret: 'discord-bot-secret',
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: process.env.NODE_ENV === 'production' || APP_URL.startsWith('https'),
      sameSite: (process.env.NODE_ENV === 'production' || APP_URL.startsWith('https')) ? 'none' : 'lax',
      httpOnly: true,
      maxAge: 24 * 60 * 60 * 1000 // 24 hours
    },
  }));

  console.log('--- CONFIGURATION CHECK ---');
  console.log(`App URL: ${APP_URL}`);
  console.log(`Redirect URI: ${REDIRECT_URI}`);
  console.log('Make sure the Redirect URI above is added to your Discord Developer Portal under OAuth2 > Redirects');
  console.log('---------------------------');

  // OAuth Routes
  app.get('/api/auth/url', (req, res) => {
    const url = oauth.generateAuthUrl({
      clientId: CLIENT_ID,
      scope: ['identify', 'guilds'],
      redirectUri: REDIRECT_URI,
    });
    res.json({ url });
  });

  app.get('/api/auth/callback', async (req, res) => {
    const code = req.query.code as string;
    if (!code) return res.status(400).send('No code provided');

    try {
      const response = await oauth.tokenRequest({
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        code,
        scope: ['identify', 'guilds'],
        grantType: 'authorization_code',
        redirectUri: REDIRECT_URI,
      });

      const user = await oauth.getUser(response.access_token);
      const guilds = await oauth.getUserGuilds(response.access_token);

      // Store in session (in production use a proper session store)
      (req.session as any).user = user;
      (req.session as any).access_token = response.access_token;

      // Update Firebase User
      const adminGuilds = guilds.filter(g => (BigInt(g.permissions) & BigInt(0x8)) === BigInt(0x8)).map(g => g.id);
      
      await db.collection('users').doc(user.id).set({
        userId: user.id,
        username: user.username,
        discriminator: user.discriminator,
        avatar: user.avatar,
        guilds: adminGuilds,
        lastLogin: new Date().toISOString(),
      }, { merge: true });

      res.send(`
        <html>
          <body>
            <script>
              if (window.opener) {
                window.opener.postMessage({ type: 'OAUTH_AUTH_SUCCESS' }, '*');
                window.close();
              } else {
                window.location.href = '/';
              }
            </script>
            <p>Authentication successful. Closing window...</p>
          </body>
        </html>
      `);
    } catch (err) {
      console.error('OAuth callback error:', err);
      res.status(500).send('Authentication failed');
    }
  });

  app.get('/api/auth/me', (req, res) => {
    res.json((req.session as any).user || null);
  });

  app.post('/api/auth/logout', (req, res) => {
    req.session.destroy(() => {
      res.json({ success: true });
    });
  });

  // Bot API
  app.get('/api/guilds', async (req, res) => {
    const user = (req.session as any).user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const userDoc = await db.collection('users').doc(user.id).get();
    if (!userDoc.exists) return res.json([]);

    const userData = userDoc.data();
    const adminGuildIds = userData?.guilds || [];

    // Filter guilds where bot is present
    const botGuilds = client.guilds.cache.filter(g => adminGuildIds.includes(g.id));
    
    res.json(botGuilds.map(g => ({
      id: g.id,
      name: g.name,
      icon: g.icon,
      memberCount: g.memberCount,
    })));
  });

  app.get('/api/guilds/:guildId', async (req, res) => {
    const { guildId } = req.params;
    const user = (req.session as any).user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const userDoc = await db.collection('users').doc(user.id).get();
    if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const guildDoc = await db.collection('guilds').doc(guildId).get();
    const data = guildDoc.exists ? guildDoc.data() : {};
    
    const settings = {
        prefix: data?.settings?.prefix || '!',
        welcomeEnabled: data?.settings?.welcomeEnabled || false,
        welcomeMessage: data?.settings?.welcomeMessage || 'Welcome to the server!',
        welcomeChannel: data?.settings?.welcomeChannel || ''
    };
    const moderation = data?.moderation || { antiSpam: true, badWordFilter: false, muteRoles: true };
    const tickets = data?.tickets || { panels: [] };
    const leveling = data?.leveling || { enabled: false, xpRate: 15, levelUpMessage: '{user} just advanced to **Level {level}**! 🎉' };
    
    // Commands
    const commandsSnapshot = await db.collection('guilds').doc(guildId).collection('commands').get();
    const commands = commandsSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));

    // Channels - separate categories and text channels
    const guild = client.guilds.cache.get(guildId);
    let channels = [];
    let categories = [];
    
    if (guild) {
      // Get all categories
      categories = guild.channels.cache
        .filter(c => c.type === 4) // Category type is 4
        .map(c => ({ id: c.id, name: c.name }));
      
      // Get all text channels
      channels = guild.channels.cache
        .filter(c => c.isTextBased()) 
        .map(c => ({ id: c.id, name: c.name }));
    }

    res.json({ settings, commands, moderation, tickets, leveling, channels, categories });
  });

  app.post('/api/guilds/:guildId/:section', async (req, res) => {
    const { guildId, section } = req.params;
    const allowedSections = ['settings', 'moderation', 'tickets', 'leveling'];
    if (!allowedSections.includes(section)) return res.status(400).json({ error: 'Invalid section' });

    const user = (req.session as any).user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const userDoc = await db.collection('users').doc(user.id).get();
    if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    await db.collection('guilds').doc(guildId).set({
      [section]: req.body,
      updatedAt: new Date().toISOString(),
    }, { merge: true });

    res.json({ success: true });
  });

  app.post('/api/guilds/:guildId/commands', async (req, res) => {
    const { guildId } = req.params;
    const user = (req.session as any).user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const userDoc = await db.collection('users').doc(user.id).get();
    if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const { name, response } = req.body;
    if (!name || !response) return res.status(400).json({ error: 'Missing name or response' });

    const cleanName = name.replace(/[^a-zA-Z0-9-]/g, '').toLowerCase();

    await db.collection('guilds').doc(guildId).collection('commands').doc(cleanName).set({
      name: cleanName,
      response,
      createdAt: new Date().toISOString(),
    });

    res.json({ success: true, id: cleanName, name: cleanName, response });
  });

  app.delete('/api/guilds/:guildId/commands/:commandId', async (req, res) => {
    const { guildId, commandId } = req.params;
    const user = (req.session as any).user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const userDoc = await db.collection('users').doc(user.id).get();
    if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    await db.collection('guilds').doc(guildId).collection('commands').doc(commandId).delete();
    res.json({ success: true });
  });

  // Ticket System API
  app.get('/api/guilds/:guildId/tickets/panels', async (req, res) => {
    const { guildId } = req.params;
    const user = (req.session as any).user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const userDoc = await db.collection('users').doc(user.id).get();
    if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const snapshot = await db.collection('guilds').doc(guildId).collection('ticketPanels').get();
    const panels = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json(panels);
  });

  app.post('/api/guilds/:guildId/tickets/panels', async (req, res) => {
    try {
      const { guildId } = req.params;
      const user = (req.session as any).user;
      if (!user) return res.status(401).json({ error: 'Unauthorized' });

      const userDoc = await db.collection('users').doc(user.id).get();
      if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      const panel = await ticketSystem.createTicketPanel(guildId, req.body);
      res.json(panel);
    } catch (error) {
      console.error('Error creating ticket panel:', error);
      res.status(500).json({ error: 'Failed to create ticket panel', details: error.message });
    }
  });

  // Application System API
  app.get('/api/guilds/:guildId/applications/forms', async (req, res) => {
    const { guildId } = req.params;
    const user = (req.session as any).user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const userDoc = await db.collection('users').doc(user.id).get();
    if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const snapshot = await db.collection('guilds').doc(guildId).collection('applicationForms').get();
    const forms = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json(forms);
  });

  app.post('/api/guilds/:guildId/applications/forms', async (req, res) => {
    try {
      const { guildId } = req.params;
      const user = (req.session as any).user;
      if (!user) return res.status(401).json({ error: 'Unauthorized' });

      const userDoc = await db.collection('users').doc(user.id).get();
      if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      const form = await applicationSystem.createApplicationForm(guildId, req.body);
      res.json(form);
    } catch (error) {
      console.error('Error creating application form:', error);
      res.status(500).json({ error: 'Failed to create application form', details: error.message });
    }
  });

  // Temp Voice System API
  app.get('/api/guilds/:guildId/tempvoice/config', async (req, res) => {
    const { guildId } = req.params;
    const user = (req.session as any).user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const userDoc = await db.collection('users').doc(user.id).get();
    if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const config = await tempVoiceSystem.getTempVoiceConfig(guildId);
    res.json(config || { enabled: false });
  });

  app.post('/api/guilds/:guildId/tempvoice/config', async (req, res) => {
    const { guildId } = req.params;
    const user = (req.session as any).user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const userDoc = await db.collection('users').doc(user.id).get();
    if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    await tempVoiceSystem.setTempVoiceConfig(guildId, req.body);
    res.json({ success: true });
  });

  // Moderation System API
  app.get('/api/guilds/:guildId/moderation/config', async (req, res) => {
    const { guildId } = req.params;
    const user = (req.session as any).user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const userDoc = await db.collection('users').doc(user.id).get();
    if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const config = await moderationSystem.getModerationConfig(guildId);
    res.json(config || { enabled: false });
  });

  app.post('/api/guilds/:guildId/moderation/config', async (req, res) => {
    const { guildId } = req.params;
    const user = (req.session as any).user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const userDoc = await db.collection('users').doc(user.id).get();
    if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    await moderationSystem.setModerationConfig(guildId, req.body);
    res.json({ success: true });
  });

  app.get('/api/guilds/:guildId/moderation/cases', async (req, res) => {
    const { guildId } = req.params;
    const userId = req.query.userId as string;
    const user = (req.session as any).user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const userDoc = await db.collection('users').doc(user.id).get();
    if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (userId) {
      const cases = await moderationSystem.getUserCases(guildId, userId);
      res.json(cases);
    } else {
      // Get all recent cases for the guild
      const snapshot = await db.collection('guilds').doc(guildId)
        .collection('moderationCases')
        .orderBy('createdAt', 'desc')
        .limit(50)
        .get();
      const cases = snapshot.docs.map(doc => doc.data());
      res.json(cases);
    }
  });

  app.get('/api/guilds/:guildId/moderation/warnings', async (req, res) => {
    const { guildId } = req.params;
    const userId = req.query.userId as string;
    const user = (req.session as any).user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const userDoc = await db.collection('users').doc(user.id).get();
    if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (userId) {
      const warnings = await moderationSystem.getUserWarnings(guildId, userId);
      res.json(warnings);
    } else {
      // Get all recent warnings for the guild
      const snapshot = await db.collection('guilds').doc(guildId)
        .collection('warnings')
        .orderBy('createdAt', 'desc')
        .limit(50)
        .get();
      const warnings = snapshot.docs.map(doc => doc.data());
      res.json(warnings);
    }
  });

  // Role System API
  app.get('/api/guilds/:guildId/roles/panels', async (req, res) => {
    const { guildId } = req.params;
    const user = (req.session as any).user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const userDoc = await db.collection('users').doc(user.id).get();
    if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const panels = await roleSystem.getReactionRolePanels(guildId);
    res.json(panels);
  });

  app.post('/api/guilds/:guildId/roles/panels', async (req, res) => {
    try {
      const { guildId } = req.params;
      const user = (req.session as any).user;
      if (!user) return res.status(401).json({ error: 'Unauthorized' });

      const userDoc = await db.collection('users').doc(user.id).get();
      if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      const panel = await roleSystem.createReactionRolePanel(guildId, req.body);
      res.json(panel);
    } catch (error) {
      console.error('Error creating reaction role panel:', error);
      res.status(500).json({ error: 'Failed to create reaction role panel', details: error.message });
    }
  });

  app.put('/api/guilds/:guildId/roles/panels/:panelId', async (req, res) => {
    try {
      const { guildId, panelId } = req.params;
      const user = (req.session as any).user;
      if (!user) return res.status(401).json({ error: 'Unauthorized' });

      const userDoc = await db.collection('users').doc(user.id).get();
      if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      await roleSystem.updateReactionRolePanel(guildId, panelId, req.body);
      res.json({ success: true });
    } catch (error) {
      console.error('Error updating reaction role panel:', error);
      res.status(500).json({ error: 'Failed to update reaction role panel', details: error.message });
    }
  });

  app.delete('/api/guilds/:guildId/roles/panels/:panelId', async (req, res) => {
    const { guildId, panelId } = req.params;
    const user = (req.session as any).user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const userDoc = await db.collection('users').doc(user.id).get();
    if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    await roleSystem.deleteReactionRolePanel(guildId, panelId);
    res.json({ success: true });
  });

  app.get('/api/guilds/:guildId/roles/auto', async (req, res) => {
    const { guildId } = req.params;
    const user = (req.session as any).user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const userDoc = await db.collection('users').doc(user.id).get();
    if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const config = await roleSystem.getAutoRoleConfig(guildId);
    res.json(config || { enabled: false });
  });

  app.post('/api/guilds/:guildId/roles/auto', async (req, res) => {
    const { guildId } = req.params;
    const user = (req.session as any).user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const userDoc = await db.collection('users').doc(user.id).get();
    if (!userDoc.exists || !(userDoc.data()?.guilds || []).includes(guildId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    await roleSystem.setupAutoRoles(guildId, req.body);
    res.json({ success: true });
  });

  // Vite middleware
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
