<template>
  <div class="site-chat-view">
    <!-- Telegram-style Layout -->
    <div class="telegram-container">
      <!-- Header with Hamburger Menu (all screen sizes) -->
      <div class="mobile-header">
        <HamburgerMenu
          :isOpen="showMobileMenu"
          @toggle="toggleMobileMenu"
          @menu-item-clicked="handleMenuItemClick"
        />
        <h1 class="mobile-title">💬 Chat</h1>
      </div>

      <!-- Mobile Menu Overlay (EXACT GNewViewer pattern) -->
      <div
        v-if="showMobileMenu"
        class="mobile-menu-overlay"
        :class="{ show: showMobileMenu }"
        @click="closeMobileMenu"
      >
        <div class="mobile-menu-content" @click.stop>
          <div class="mobile-menu-header">
            <h5>Menu</h5>
            <button class="btn-close" @click="closeMobileMenu" aria-label="Close"></button>
          </div>

          <!-- Rooms Section -->
          <div class="mobile-menu-section">
            <h6>Rooms</h6>
            <div
              v-for="chat in rooms"
              :key="chat.id"
              class="mobile-room-item"
              @click="selectChatMobile(chat.id)"
            >
              <div class="room-info">
                <div class="chat-avatar">
                  <div class="avatar-circle" :style="{ backgroundColor: chat.color }">
                    <i :class="getChatIcon(chat.type)"></i>
                  </div>
                </div>
                <div class="chat-details">
                  <h5>{{ chat.name }}</h5>
                  <p class="room-description">{{ chat.description }}</p>
                </div>
              </div>
            </div>
          </div>

          <!-- Actions Section -->
          <div class="mobile-menu-section">
            <h6>Actions</h6>
            <button class="mobile-action-btn" @click="createNewGroupMobile">
              <i class="bi bi-people-fill"></i>
              Create Group
            </button>
            <button class="mobile-action-btn" @click="createNewChannelMobile">
              <i class="bi bi-megaphone-fill"></i>
              Create Channel
            </button>
            <button class="mobile-action-btn" @click="openMyProfileMobile">
              <i class="bi bi-person-fill"></i>
              My Profile
            </button>
          </div>
        </div>
      </div>

      <!-- Chat Messages Panel -->
      <div class="chat-messages-panel" v-if="selectedChatId">
        <!-- Chat Header -->
        <div class="chat-header-bar">
          <div class="chat-info-section">
            <div class="chat-avatar-small">
              <div class="avatar-circle-small" :style="{ backgroundColor: selectedChat?.color }">
                <i :class="getChatIcon(selectedChat?.type)"></i>
              </div>
            </div>
            <div class="chat-details">
              <h5>{{ selectedChat?.name }}</h5>
              <small>
                Room: {{ selectedChat?.id }} • {{ selectedChat?.memberCount }} members
                <button
                  class="copy-room-id-btn"
                  @click="copyRoomId"
                  title="Copy room URL"
                  v-if="selectedChat"
                >
                  <i class="bi bi-link-45deg"></i>
                </button>
              </small>
            </div>
          </div>

          <!-- Group Info Toggle Button -->
          <button
            class="group-info-toggle"
            @click="toggleGroupInfo"
            :class="{ active: showGroupInfo }"
            title="Group info"
          >
            <i class="bi bi-info-circle"></i>
          </button>
        </div>

        <!-- Chat Messages Component -->
        <SiteChatMessagesView
          ref="chatMessagesRef"
          :chatId="selectedChatId"
          :chatInfo="selectedChat"
          @message-sent="handleMessageSent"
          @show-group-info="showGroupInfo = true"
        />
      </div>

      <!-- Empty State Panel -->
      <div v-else class="chat-empty-state-panel">
        <div class="empty-content">
          <i class="bi bi-chat-dots empty-icon"></i>
          <h4>Select a chat to start messaging</h4>
          <p class="text-muted">Choose from your existing conversations or create a new one</p>
        </div>
      </div>

      <!-- Right Panel - Group Info -->
      <div v-if="showGroupInfo && selectedChat" class="group-info-panel-wrapper">
        <SiteChatGroupInfo
          :groupInfo="selectedChat"
          :currentUserId="userStore.user_id"
          @close="showGroupInfo = false"
          @notifications-changed="handleNotificationsChanged"
          @edit-group="handleEditGroup"
          @invite-members="handleInviteMembers"
          @invitation-sent="handleInvitationSent"
          @leave-group="handleLeaveGroup"
          @display-name-changed="handleDisplayNameChanged"
          @delete-room="handleDeleteRoom"
          @members-loaded="handleMembersLoaded"
        />
      </div>
    </div>

    <!-- Create Group/Channel Modal -->
    <div
      v-if="showCreateModal"
      class="modal fade show"
      style="display: block; background: rgba(0, 0, 0, 0.5)"
      @click="closeCreateModal"
    >
      <div class="modal-dialog" @click.stop>
        <div class="modal-content">
          <div class="modal-header">
            <h5 class="modal-title">
              {{ createType === 'group' ? 'Create New Group' : 'Create New Channel' }}
            </h5>
            <small class="text-muted">
              {{ createType === 'group' ? 'KnowledgeGraph Discussion' : 'Domain Community' }}
            </small>
            <button @click="closeCreateModal" class="btn-close"></button>
          </div>

          <div class="modal-body">
            <!-- Room Creation Form -->
            <div class="mb-3">
              <label class="form-label">
                {{ createType === 'group' ? 'Group' : 'Channel' }} Name:
              </label>
              <input
                v-model="newRoomData.name"
                type="text"
                class="form-control"
                :placeholder="
                  createType === 'group' ? 'Knowledge Graph Discussion' : 'General Discussion'
                "
              />
            </div>

            <div class="mb-3">
              <label class="form-label">Description:</label>
              <textarea
                v-model="newRoomData.description"
                class="form-control"
                rows="3"
                :placeholder="getDescriptionPlaceholder()"
              ></textarea>
            </div>

            <div v-if="createType === 'group'" class="mb-3">
              <label class="form-label">KnowledgeGraph ID (Optional):</label>
              <input
                v-model="newRoomData.graphId"
                type="text"
                class="form-control"
                placeholder="Link to specific knowledge graph"
              />
            </div>

            <!-- Preview -->
            <div class="room-preview">
              <h6>Preview:</h6>
              <div class="preview-chat-item">
                <div class="chat-avatar">
                  <div class="avatar-circle" :style="{ backgroundColor: getPreviewColor() }">
                    <i
                      :class="createType === 'group' ? 'bi bi-people-fill' : 'bi bi-megaphone-fill'"
                    ></i>
                  </div>
                </div>
                <div class="chat-info">
                  <h6>
                    {{
                      newRoomData.name || (createType === 'group' ? 'Group Name' : 'Channel Name')
                    }}
                  </h6>
                  <small>{{ newRoomData.description || 'Description...' }}</small>
                </div>
              </div>
            </div>
          </div>

          <div class="modal-footer">
            <button @click="closeCreateModal" class="btn btn-secondary">Cancel</button>
            <button
              @click="createRoom"
              class="btn btn-primary"
              :disabled="!newRoomData.name.trim()"
            >
              <i class="bi bi-plus-circle"></i>
              Create {{ createType === 'group' ? 'Group' : 'Channel' }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useUserStore } from '@/stores/userStore'
import { useBranding } from '@/composables/useBranding'
import { API_CONFIG, ownerHeaders } from '@/config/api'
import SiteChatMessagesView from '@/components/SiteChatMessagesView.vue'
import SiteChatGroupInfo from '@/components/SiteChatGroupInfo.vue'
import HamburgerMenu from '@/components/HamburgerMenu.vue'

// Props
const props = defineProps({
  domain: {
    type: String,
    default: null,
  },
})

// Composables
const route = useRoute()
const router = useRouter()
const userStore = useUserStore()
const { currentDomain, currentLogo, currentSiteTitle, currentTheme } = useBranding()

// State
const loading = ref(false)
const showCreateModal = ref(false)
const showGroupInfo = ref(false)
const createType = ref('group') // 'group' or 'channel'
const selectedChatId = ref('test-group')
const nightMode = ref(false)
const chatMessagesRef = ref(null) // Reference to SiteChatMessagesView component

const newRoomData = ref({
  name: '',
  description: '',
  graphId: '', // For groups linked to knowledge graphs
})

// Room management with localStorage persistence
const rooms = ref([])

// Default rooms (created if none exist)
const defaultRooms = [
  {
    id: 'general',
    name: 'General Discussion',
    description: 'Welcome to the general chat room',
    type: 'channel',
    color: '#3b82f6',
    memberCount: 1, // Creator becomes first member
    unreadCount: 0,
    lastMessage: 'Welcome to the chat!',
    lastActivity: new Date(),
  },
  {
    id: 'demo-room',
    name: 'Demo Room',
    description: 'Try out the real-time messaging features',
    type: 'group',
    color: '#4ade80',
    memberCount: 1, // Creator becomes first member
    unreadCount: 0,
    lastMessage: 'This is a demo room for testing',
    lastActivity: new Date(),
  },
]

// Computed properties
const canCreateRooms = computed(() => {
  return userStore.role === 'Superadmin' || userStore.role === 'Admin'
})

const userRole = computed(() => {
  return userStore.role || 'User'
})

const selectedChat = computed(() => {
  return rooms.value.find((chat) => chat.id === selectedChatId.value)
})

// Methods

// Debug function to show current user state (can be called anytime)
const debugUserState = () => {
  // User state debugging removed
  return {
    email: userStore.email,
    user_id: userStore.user_id,
    loggedIn: userStore.loggedIn,
    role: userStore.role,
    localStorage: JSON.parse(localStorage.getItem('user') || '{}'),
  }
}

// Expose debug function to global scope for easy testing
window.debugUserState = debugUserState

// Test function for room creation (can be called from browser console)
const testRoomCreation = async (roomName = 'Test Room') => {
  // Testing room creation
  debugUserState()

  try {
    const testRoom = await addNewRoomToDatabase({
      name: roomName,
      description: 'Test room created from console',
      type: 'group',
    })
    // Test room creation successful
    return testRoom
  } catch (error) {
    console.error('❌ Test room creation failed:', error)
    throw error
  }
}

window.testRoomCreation = testRoomCreation

// Room Management with Database API
const loadRoomsFromDatabase = async () => {
  try {
    console.log('📂 Loading rooms from database...')
    const response = await fetch(`${API_CONFIG.baseUrl}/api/chat-rooms?domain=vegvisr.org`)
    const data = await response.json()

    if (data.success) {
      rooms.value = data.rooms.map((room) => ({
        id: room.room_id,
        name: room.room_name,
        description: room.room_description || '',
        type: room.room_type,
        color: generateRandomColor(),
        memberCount: room.member_count || 0,
        unreadCount: 0,
        lastMessage: room.room_description || 'Room created',
        lastActivity: new Date(room.created_at),
      }))
      // Loaded rooms from database
    } else {
      // Failed to load rooms
      // Fallback to default rooms
      rooms.value = [...defaultRooms]
    }
  } catch (error) {
    // Error loading rooms from database
    // Fallback to default rooms
    rooms.value = [...defaultRooms]
  }
}

// Room activity update (no longer needed with database, but keeping for UI updates)
const updateRoomActivity = (roomId, message) => {
  const room = rooms.value.find((r) => r.id === roomId)
  if (room) {
    room.lastMessage = message
    room.lastActivity = new Date()
    // Updated room activity for UI
  }
}

const addNewRoomToDatabase = async (roomData) => {
  try {
    const payload = {
      roomName: roomData.name,
      description: roomData.description,
      roomType: roomData.type || 'group',
      createdBy: userStore.user_id,
      domain: 'vegvisr.org',
    }

    // Creating room via API

    const response = await fetch(`${API_CONFIG.baseUrl}/api/chat-rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })

    const data = await response.json()

    if (data.success) {
      const newRoom = {
        id: data.room.id,
        name: data.room.name,
        description: data.room.description,
        type: data.room.type,
        color: generateRandomColor(),
        memberCount: 1,
        unreadCount: 0,
        lastMessage: 'Room created',
        lastActivity: new Date(data.room.created),
      }
      rooms.value.unshift(newRoom) // Add to beginning of list
      // Created new room
      return newRoom
    } else {
      console.error('❌ Room creation failed:', data.error)
      throw new Error(data.error || 'Failed to create room')
    }
  } catch (error) {
    console.error('❌ Error creating room:', error)
    throw error
  }
}

const generateRandomColor = () => {
  const colors = [
    '#4ade80',
    '#3b82f6',
    '#8b5cf6',
    '#f59e0b',
    '#ef4444',
    '#06b6d4',
    '#84cc16',
    '#f97316',
    '#ec4899',
    '#10b981',
    '#6366f1',
    '#14b8a6',
  ]
  return colors[Math.floor(Math.random() * colors.length)]
}

// URL Parameter Handling
const handleUrlRoom = () => {
  const roomFromUrl = route.query.room
  if (roomFromUrl) {
    // Room from URL

    // Check if room exists
    let existingRoom = rooms.value.find((r) => r.id === roomFromUrl)

    // If room doesn't exist in database, user needs to create it manually
    if (!existingRoom) {
      // Room from URL not found in database
      // Default to general room instead
      selectedChatId.value = 'general'
      return
    }

    // Select the room
    selectedChatId.value = roomFromUrl
    // Auto-selected room from URL
  } else {
    // Default to general room if no URL param
    selectedChatId.value = 'general'
  }
}

// Sidebar Management

// Chat Management
const selectChat = (chatId) => {
  // Clear group info when selecting a different chat
  if (selectedChatId.value !== chatId) {
    showGroupInfo.value = false
  }

  selectedChatId.value = chatId
  // Selected chat

  // On mobile, close the sidebar after selecting a room
  if (window.innerWidth <= 768) {
    showSidebar.value = false
    // Mobile sidebar closed after room select
  }

  // Update URL to reflect selected room
  router.replace({ query: { room: chatId } })

  // Clear unread count for selected chat
  const chat = rooms.value.find((c) => c.id === chatId)
  if (chat && chat.unreadCount > 0) {
    chat.unreadCount = 0
    // Cleared unread count for room
  }
}

const getChatIcon = (chatType) => {
  return chatType === 'group' ? 'bi bi-people-fill' : 'bi bi-megaphone-fill'
}

const formatChatTime = (date) => {
  if (!date) return ''

  const now = new Date()
  const diff = now - date
  const minutes = Math.floor(diff / (1000 * 60))
  const hours = Math.floor(diff / (1000 * 60 * 60))
  const days = Math.floor(diff / (1000 * 60 * 60 * 24))

  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  if (hours < 24) return `${hours}h`
  if (days < 7) return `${days}d`

  return date.toLocaleDateString()
}

// Sidebar Menu Actions
const openMyProfile = () => {
  router.push('/user')
  // Opening profile
}

const createNewGroup = () => {
  createType.value = 'group'
  showCreateModal.value = true
  // Creating new group
}

const createNewChannel = () => {
  createType.value = 'channel'
  showCreateModal.value = true
  // Creating new channel
}

const openContacts = () => {
  console.log('Opening contacts (coming soon)')
  alert('Contacts feature will be implemented in next phase')
}

const openCalls = () => {
  console.log('Opening calls (coming soon)')
  alert('Calls feature will be implemented in next phase')
}

const openSavedMessages = () => {
  console.log('Opening saved messages (coming soon)')
  alert('Saved messages feature will be implemented in next phase')
}

const openSettings = () => {
  console.log('Opening settings')
  router.push('/user')
}

const toggleNightMode = () => {
  nightMode.value = !nightMode.value
  console.log('Night mode toggled:', nightMode.value)
  // TODO: Apply night mode theme
}

// Modal Management
const closeCreateModal = () => {
  showCreateModal.value = false
  // Reset form data
  newRoomData.value = {
    name: '',
    description: '',
    graphId: '',
  }
}

const getDescriptionPlaceholder = () => {
  return createType.value === 'group'
    ? 'Discuss topics related to a specific knowledge graph'
    : 'Community discussions and updates for this domain'
}

const getPreviewColor = () => {
  return createType.value === 'group' ? '#4ade80' : '#3b82f6'
}

const createRoom = async () => {
  if (!newRoomData.value.name.trim()) return

  // Check if user is logged in
  if (!userStore.email) {
    alert('You must be logged in to create a room.')
    return
  }

  // If user_id is not available, fetch it (following UserDashboard pattern)
  if (!userStore.user_id) {
    try {
      // Fetching user_id for room creation
      const response = await fetch(
        `${API_CONFIG.baseUrl}/userdata?email=${encodeURIComponent(userStore.email)}`,
        { headers: ownerHeaders() },
      )
      const userData = await response.json()

      if (userData.user_id) {
        userStore.setUserId(userData.user_id)
        // Got user_id for room creation
      } else {
        alert('Unable to get user information. Please visit your dashboard first.')
        return
      }
    } catch (error) {
      console.error('Error fetching user data:', error)
      alert('Unable to verify user information. Please visit your dashboard first.')
      return
    }
  }

  // Creating room

  try {
    // Create new room using database API
    const newRoom = await addNewRoomToDatabase({
      name: newRoomData.value.name,
      description: newRoomData.value.description,
      type: createType.value,
      graphId: newRoomData.value.graphId,
    })
    // Auto-select the new room
    selectChat(newRoom.id)
    // Show success message
    const typeName = createType.value === 'group' ? 'Group' : 'Channel'
    // Room created successfully
    closeCreateModal()
  } catch (error) {
    console.error('Failed to create room:', error)
    alert('Failed to create room. Please try again.')
  }
}

const sendMessage = () => {
  // This method is called from the message component
  // Message sent in room
}

// SuperAdmin Room Deletion
const deleteRoom = async (roomId) => {
  // Verify SuperAdmin role
  if (userStore.role !== 'Superadmin') {
    alert('Access denied: SuperAdmin role required')
    return
  }

  // Get room name for confirmation
  const room = rooms.value.find((r) => r.id === roomId)
  const roomName = room ? room.name : 'Unknown Room'

  // Confirmation dialog
  if (
    !confirm(
      `Are you sure you want to delete the room "${roomName}"?\n\nThis will hide the room from all users.`,
    )
  ) {
    return
  }

  try {
    const response = await fetch(`${API_CONFIG.baseUrl}/api/chat-rooms/${roomId}`, {
      method: 'DELETE',
    })

    const data = await response.json()

    if (data.success) {
      // Remove room from UI immediately
      rooms.value = rooms.value.filter((r) => r.id !== roomId)

      // If this was the selected room, clear selection
      if (selectedChatId.value === roomId) {
        selectedChatId.value = null
        showGroupInfo.value = false
      }

      alert(`Room "${roomName}" has been deleted successfully.`)
    } else {
      console.error('❌ Room deletion failed:', data.error)
      alert(`Failed to delete room: ${data.error}`)
    }
  } catch (error) {
    console.error('❌ Error deleting room:', error)
    alert('Failed to delete room. Please try again.')
  }
}

const handleMessageSent = (message) => {
  // Update room activity when a message is sent
  if (selectedChatId.value && message) {
    const preview = typeof message === 'string' ? message : message.content || 'New message'
    updateRoomActivity(
      selectedChatId.value,
      preview.substring(0, 50) + (preview.length > 50 ? '...' : ''),
    )
  }
}

// Room URL Sharing
const copyRoomId = async () => {
  if (!selectedChat.value) return

  const currentUrl = window.location.origin + window.location.pathname
  const roomUrl = `${currentUrl}?room=${selectedChat.value.id}`

  try {
    await navigator.clipboard.writeText(roomUrl)

    // Visual feedback
    const button = event.target.closest('.copy-room-id-btn')
    const originalIcon = button.innerHTML
    button.innerHTML = '<i class="bi bi-check"></i>'
    button.classList.add('copied')

    setTimeout(() => {
      button.innerHTML = originalIcon
      button.classList.remove('copied')
    }, 2000)
  } catch (error) {
    console.error('Failed to copy room URL:', error)

    // Fallback - show URL in prompt
    prompt('Copy this room URL:', roomUrl)
  }
}

// Group Info Management
const toggleGroupInfo = () => {
  showGroupInfo.value = !showGroupInfo.value
  // Group info toggled

  // On mobile, add mobile-open class for animation
  if (window.innerWidth <= 768) {
    nextTick(() => {
      const groupInfoPanel = document.querySelector('.group-info-panel-wrapper')
      if (groupInfoPanel) {
        if (showGroupInfo.value) {
          groupInfoPanel.classList.add('mobile-open')
        } else {
          groupInfoPanel.classList.remove('mobile-open')
        }
      }
    })
  }
}

// Mobile panel management
const isMobile = computed(() => window.innerWidth <= 768)

const handleNotificationsChanged = (enabled) => {
  console.log('Notifications changed:', enabled)
  // Update user preferences via API
}

const handleEditGroup = () => {
  console.log('Edit group requested')
  showGroupInfo.value = false
  // Show group edit modal (to be implemented)
}

const handleInviteMembers = () => {
  console.log('Invite members requested')
  showGroupInfo.value = false
  // Show member invitation modal (to be implemented)
}

const handleInvitationSent = (invitationData) => {
  console.log('Invitation sent successfully:', invitationData)
  // Optionally refresh the members list or show a success notification
  // The invitation modal is handled within SiteChatGroupInfo component
}

const handleLeaveGroup = () => {
  console.log('Leave group requested')
  showGroupInfo.value = false
  // Handle leaving the group
}

const handleDeleteRoom = () => {
  if (!selectedChat.value) return
  deleteRoom(selectedChat.value.id)
  showGroupInfo.value = false
}

const handleDisplayNameChanged = (newDisplayName) => {
  // Trigger reconnection in the chat messages component
  if (chatMessagesRef.value && chatMessagesRef.value.reconnectWithNewDisplayName) {
    chatMessagesRef.value.reconnectWithNewDisplayName(newDisplayName)
  } else {
    console.error('❌ Chat messages component ref not available for reconnection')
  }
}

const handleMembersLoaded = (data) => {
  // Update the selected chat's member count with real data
  if (selectedChat.value) {
    selectedChat.value.memberCount = data.memberCount
    console.log('✅ Updated room member count:', data.memberCount)
  }

  // Also update the room in the rooms array for consistency
  const roomIndex = rooms.value.findIndex((room) => room.id === selectedChat.value?.id)
  if (roomIndex !== -1) {
    rooms.value[roomIndex].memberCount = data.memberCount
  }
}

// Keyboard shortcuts
const handleEscKey = (event) => {
  if (event.key === 'Escape') {
    if (showCreateModal.value) {
      closeCreateModal()
    }
  }
}

// Lifecycle
onMounted(() => {
  console.log('🚀 SiteChatView mounted - User:', userStore.email, 'ID:', userStore.user_id)
  console.log('Current domain:', currentDomain.value)
  console.log('User role:', userRole.value)
  console.log('Can create rooms:', canCreateRooms.value)

  // Initialize room management system and handle URL after loading
  loadRoomsFromDatabase().then(() => {
    // Handle URL room parameter after rooms are loaded
    handleUrlRoom()
  })

  // Add keyboard listener
  document.addEventListener('keydown', handleEscKey)
})

onUnmounted(() => {
  // Cleanup
  document.removeEventListener('keydown', handleEscKey)
  document.body.style.overflow = '' // Restore body scroll
})

// Mobile Menu Logic (EXACT GNewViewer pattern)
const showMobileMenu = ref(false)

const toggleMobileMenu = () => {
  console.log('Toggle mobile menu called, current state:', showMobileMenu.value)
  showMobileMenu.value = !showMobileMenu.value
  if (showMobileMenu.value) {
    document.body.style.overflow = 'hidden'
    console.log('Mobile menu opened')
  } else {
    document.body.style.overflow = ''
    console.log('Mobile menu closed')
  }
}

const closeMobileMenu = () => {
  showMobileMenu.value = false
  document.body.style.overflow = ''
}

const handleMenuItemClick = (item) => {
  console.log('Menu item clicked:', item)
}

// Mobile menu action wrappers (perform action and close menu)
const selectChatMobile = (chatId) => {
  selectChat(chatId)
  closeMobileMenu()
}

const createNewGroupMobile = () => {
  closeMobileMenu()
  createNewGroup()
}

const createNewChannelMobile = () => {
  closeMobileMenu()
  createNewChannel()
}

const openMyProfileMobile = () => {
  closeMobileMenu()
  openMyProfile()
}
</script>

<style scoped>
/* Main Container - Telegram Desktop Style */
.site-chat-view {
  height: calc(100vh - 80px);
  background-color: #f4f4f5;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  overflow: hidden;
}

.telegram-container {
  display: flex;
  flex-direction: column;
  height: calc(100vh - 80px);
  position: relative;
}

/* Hamburger Button - Telegram Style */
.hamburger-button {
  background: rgba(255, 255, 255, 0.8);
  border: none;
  border-radius: 50%;
  cursor: pointer;
  padding: 8px;
  display: flex;
  flex-direction: column;
  justify-content: space-around;
  width: 32px;
  height: 32px;
  position: relative;
  transition: all 0.2s ease;
}

.hamburger-button:hover {
  background: rgba(255, 255, 255, 1);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
}

.hamburger-line {
  width: 16px;
  height: 2px;
  background-color: #6b7280;
  border-radius: 2px;
  transition: all 0.3s ease;
}

.hamburger-button.active .hamburger-line:nth-child(1) {
  transform: rotate(45deg) translate(4px, 4px);
}

.hamburger-button.active .hamburger-line:nth-child(2) {
  opacity: 0;
}

.hamburger-button.active .hamburger-line:nth-child(3) {
  transform: rotate(-45deg) translate(4px, -4px);
}

.search-container {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 8px;
}

.search-input {
  flex: 1;
  padding: 8px 16px;
  border: 1px solid #e5e7eb;
  border-radius: 20px;
  background: #f9fafb;
  font-size: 14px;
  outline: none;
  transition: all 0.2s ease;
}

.search-input:focus {
  background: white;
  border-color: #3b82f6;
  box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.1);
}

.create-room-btn {
  background: #3b82f6;
  border: none;
  border-radius: 50%;
  width: 32px;
  height: 32px;
  color: white;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: all 0.2s;
}

.create-room-btn:hover {
  background: #2563eb;
  transform: scale(1.05);
}

.create-room-btn i {
  font-size: 14px;
}

/* Chat List */
.chats-list {
  flex: 1;
  overflow-y: auto;
}

.chat-item {
  display: flex;
  align-items: center;
  padding: 12px 16px;
  cursor: pointer;
  transition: background-color 0.1s ease;
  border-bottom: 1px solid rgba(229, 231, 235, 0.5);
}

.chat-item:hover {
  background-color: #f9fafb;
}

.chat-item.active {
  background-color: #3b82f6;
  color: white;
}

.chat-item.unread {
  background-color: #fef3c7;
}

.chat-item.active.unread {
  background-color: #3b82f6;
}

.chat-avatar {
  margin-right: 12px;
}

.avatar-circle {
  width: 48px;
  height: 48px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  color: white;
  font-size: 18px;
}

.avatar-circle-small {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  color: white;
  font-size: 14px;
}

.chat-info {
  flex: 1;
  overflow: hidden;
}

.chat-header-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 4px;
}

.chat-title {
  font-weight: 500;
  font-size: 14px;
  margin: 0;
  color: inherit;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chat-time {
  font-size: 12px;
  color: #9ca3af;
  flex-shrink: 0;
}

.chat-item.active .chat-time {
  color: rgba(255, 255, 255, 0.8);
}

.chat-preview-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.chat-preview {
  font-size: 13px;
  color: #6b7280;
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
}

.chat-item.active .chat-preview {
  color: rgba(255, 255, 255, 0.8);
}

.unread-badge {
  background: #3b82f6;
  color: white;
  font-size: 12px;
  font-weight: 500;
  padding: 2px 8px;
  border-radius: 12px;
  min-width: 20px;
  text-align: center;
  flex-shrink: 0;
}

/* Middle Panel - Chat Messages */
.chat-messages-panel {
  flex: 1;
  background: white;
  display: flex;
  flex-direction: column;
  min-width: 0;
  overflow: hidden;
}

.chat-empty-state-panel {
  flex: 1;
  background: #f9fafb;
  display: flex;
  align-items: center;
  justify-content: center;
}

.chat-empty-state-panel .empty-content {
  text-align: center;
  background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
  color: white;
  padding: 60px 40px;
  border-radius: 20px;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.1);
}

/* Right Panel - Group Info Wrapper */
.group-info-panel-wrapper {
  flex-shrink: 0;
  background: white;
}

.empty-content h4 {
  margin: 16px 0 8px 0;
  font-weight: 400;
}

.empty-icon {
  font-size: 4rem;
  opacity: 0.8;
  margin-bottom: 16px;
}

.chat-header-bar {
  padding: 12px 20px;
  border-bottom: 1px solid #e5e7eb;
  background: #f9fafb;
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.chat-info-section {
  display: flex;
  align-items: center;
  flex: 1;
}

.group-info-toggle {
  background: none;
  border: none;
  color: #6b7280;
  padding: 8px;
  border-radius: 50%;
  cursor: pointer;
  transition: all 0.2s ease;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
}

.group-info-toggle:hover {
  background: #f3f4f6;
  color: #374151;
}

.group-info-toggle.active {
  background: #3b82f6;
  color: white;
}

.group-info-toggle.active:hover {
  background: #2563eb;
}

.chat-avatar-small {
  margin-right: 12px;
}

.chat-details h5 {
  margin: 0 0 2px 0;
  font-size: 16px;
  font-weight: 500;
  color: #1f2937;
}

.chat-details small {
  color: #6b7280;
  font-size: 13px;
  display: flex;
  align-items: center;
  gap: 6px;
}

.copy-room-id-btn {
  background: none;
  border: none;
  color: #6b7280;
  padding: 2px 4px;
  border-radius: 4px;
  cursor: pointer;
  transition: all 0.2s ease;
  font-size: 12px;
  display: inline-flex;
  align-items: center;
}

.copy-room-id-btn:hover {
  background: #f3f4f6;
  color: #3b82f6;
}

.copy-room-id-btn.copied {
  color: #10b981;
  background: #d1fae5;
}

.chat-messages-area {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #f9fafb;
}

.messages-placeholder {
  text-align: center;
  color: #6b7280;
}

.chat-input-area {
  padding: 16px 20px;
  border-top: 1px solid #e5e7eb;
  background: white;
}

.message-input-container {
  display: flex;
  gap: 12px;
  align-items: center;
}

.message-input {
  flex: 1;
  padding: 12px 16px;
  border: 1px solid #e5e7eb;
  border-radius: 20px;
  font-size: 14px;
  outline: none;
  transition: border-color 0.2s ease;
}

.message-input:focus {
  border-color: #3b82f6;
}

.send-button {
  background: #3b82f6;
  border: none;
  color: white;
  border-radius: 50%;
  width: 40px;
  height: 40px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background-color 0.2s ease;
}

.send-button:hover {
  background: #2563eb;
}

@keyframes slideInFromLeft {
  from {
    transform: translateX(-100%);
    opacity: 0;
  }
  to {
    transform: translateX(0);
    opacity: 1;
  }
}

.profile-section {
  padding: 20px;
  background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
  color: white;
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.profile-info {
  display: flex;
  align-items: center;
  flex: 1;
}

.profile-avatar {
  margin-right: 12px;
}

.profile-image {
  width: 40px;
  height: 40px;
  border-radius: 50%;
  object-fit: cover;
}

.profile-name {
  margin: 0 0 2px 0;
  font-size: 16px;
  font-weight: 500;
}

.profile-status {
  margin: 0;
  font-size: 13px;
  opacity: 0.9;
}

.profile-settings-btn {
  background: rgba(255, 255, 255, 0.2);
  border: none;
  color: white;
  border-radius: 50%;
  width: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background-color 0.2s ease;
}

.profile-settings-btn:hover {
  background: rgba(255, 255, 255, 0.3);
}

.menu-section {
  flex: 1;
  padding: 8px 0;
}

.menu-item {
  display: flex;
  align-items: center;
  padding: 16px 24px;
  cursor: pointer;
  transition: background-color 0.2s ease;
  position: relative;
}

.menu-item:hover {
  background-color: #f9fafb;
}

.menu-icon {
  width: 24px;
  font-size: 20px;
  margin-right: 32px;
  color: #6b7280;
  text-align: center;
}

.menu-item span {
  font-size: 14px;
  font-weight: 400;
  color: #1f2937;
}

.menu-description {
  display: block;
  font-size: 12px;
  color: #9ca3af;
  margin-top: 2px;
}

.toggle-switch {
  margin-left: auto;
}

.toggle-switch input[type='checkbox'] {
  width: 44px;
  height: 24px;
  border-radius: 12px;
  background: #e5e7eb;
  appearance: none;
  cursor: pointer;
  position: relative;
  transition: background 0.3s ease;
}

.toggle-switch input[type='checkbox']:checked {
  background: #3b82f6;
}

.toggle-switch input[type='checkbox']::before {
  content: '';
  position: absolute;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: white;
  top: 2px;
  left: 2px;
  transition: transform 0.3s ease;
}

.toggle-switch input[type='checkbox']:checked::before {
  transform: translateX(20px);
}

.version-info {
  padding: 16px 24px;
  border-top: 1px solid #e5e7eb;
  text-align: center;
}

.version-info p {
  margin: 0 0 4px 0;
  font-size: 14px;
  color: #1f2937;
  font-weight: 500;
}

.version-info small {
  color: #6b7280;
  font-size: 12px;
}

/* Create Modal Styles */
.modal.show {
  display: flex !important;
  align-items: center;
  justify-content: center;
}

.room-preview {
  background: #f9fafb;
  border-radius: 8px;
  padding: 16px;
  margin-top: 16px;
}

.preview-chat-item {
  display: flex;
  align-items: center;
  padding: 12px;
  background: white;
  border-radius: 8px;
  border: 1px solid #e5e7eb;
}

.preview-chat-item .chat-avatar {
  margin-right: 12px;
}

.preview-chat-item h6 {
  margin: 0 0 4px 0;
  font-size: 14px;
  font-weight: 500;
}

.preview-chat-item small {
  color: #6b7280;
  font-size: 12px;
}

/* Responsive Design */
@media (max-width: 1200px) {
  .group-info-panel-wrapper {
    width: 320px;
  }
}

@media (max-width: 992px) {
  .group-info-panel-wrapper {
    width: 300px;
  }
}

@media (max-width: 768px) {
  .telegram-container {
    position: relative;
    height: calc(100vh - 120px); /* More space taken by mobile navbar */
  }

  .site-chat-view {
    height: calc(100vh - 120px); /* Account for mobile navbar being taller */
  }

  .chat-messages-panel {
    width: 100%;
  }

  .group-info-panel-wrapper {
    position: fixed;
    top: 0;
    right: 0;
    width: 100%;
    height: 100vh;
    z-index: 1002;
    transform: translateX(100%);
    transition: transform 0.3s ease;
  }

  .group-info-panel-wrapper.mobile-open {
    transform: translateX(0);
  }

  .chat-empty-state-panel .empty-content {
    padding: 40px 20px;
    margin: 20px;
  }
}

@media (max-width: 480px) {
  .empty-icon {
    font-size: 3rem;
  }

  .empty-content h4 {
    font-size: 1.2rem;
  }
}

/* Mobile Header (EXACT GNewViewer pattern) */
.mobile-header {
  display: flex;
  align-items: center;
  padding: 1rem 1.5rem;
  background-color: var(--bs-body-bg);
  border-bottom: 1px solid #eee;
  position: sticky;
  top: 0;
  z-index: 1040;
  height: 60px; /* Reduced height to account for navigation bar */
  flex-shrink: 0;
}

.mobile-title {
  margin-bottom: 0;
  margin-left: 1rem;
  font-size: 1.25rem;
  font-weight: 600;
}

/* Mobile Menu Overlay Styles (EXACT GNewViewer pattern) */
.mobile-menu-overlay {
  position: fixed;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  background-color: rgba(0, 0, 0, 0.5);
  z-index: 1050;
  display: flex;
  justify-content: flex-start;
  opacity: 0;
  visibility: hidden;
  transition:
    opacity 0.3s ease-in-out,
    visibility 0.3s ease-in-out;
}

.mobile-menu-overlay.show {
  opacity: 1;
  visibility: visible;
}

.mobile-menu-content {
  background-color: var(--bs-body-bg);
  width: 80%;
  max-width: 400px;
  height: 100%;
  box-shadow: 2px 0 10px rgba(0, 0, 0, 0.2);
  transform: translateX(-100%);
  transition: transform 0.3s ease-in-out;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
}

.mobile-menu-overlay.show .mobile-menu-content {
  transform: translateX(0);
}

.mobile-menu-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 1rem 1.5rem;
  border-bottom: 1px solid #eee;
}

.mobile-menu-header h5 {
  margin-bottom: 0;
}

.mobile-menu-section {
  padding: 1rem 1.5rem;
  border-bottom: 1px solid #eee;
}

.mobile-menu-section h6 {
  margin-bottom: 1rem;
  color: #6c757d;
  font-weight: 600;
}

.mobile-room-item {
  padding: 0.75rem 0;
  border-bottom: 1px solid #f8f9fa;
  cursor: pointer;
  transition: background 0.2s;
}

.mobile-room-item:hover {
  background: #f8f9fa;
}

.mobile-room-item:last-child {
  border-bottom: none;
}

.mobile-room-item .room-info {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

.mobile-room-item .chat-avatar {
  flex-shrink: 0;
}

.mobile-room-item .chat-details h5 {
  margin: 0 0 0.25rem 0;
  font-size: 1rem;
  font-weight: 600;
}

.mobile-room-item .room-description {
  font-size: 0.875rem;
  color: #6c757d;
  margin: 0;
}

.mobile-action-btn {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.75rem 1rem;
  background: #f8f9fa;
  border: 1px solid #dee2e6;
  border-radius: 0.375rem;
  cursor: pointer;
  transition: all 0.2s;
  font-size: 0.9rem;
  text-align: left;
  width: 100%;
  margin-bottom: 0.5rem;
}

.mobile-action-btn:hover {
  background: #e9ecef;
  border-color: #ced4da;
}

.mobile-action-btn i {
  color: #007bff;
}
</style>
